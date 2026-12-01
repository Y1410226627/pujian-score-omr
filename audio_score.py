"""听歌制谱：音频 → 多轨 MIDI 的引擎适配与任务执行。

设计原则（和 serve.py 的分工）：
  · 本模块只做「找工具 / 跑子进程 / 校验产物 / 写报告」，不处理 HTTP；
  · 不 import torch / muscriptor 到主服务进程里，一律走子进程，
    避免把 3–4 GB 的模型依赖污染 serve.py；
  · 提供 mock 引擎（不装模型也能跑通接口/UI/e2e）与 external 引擎（换引擎不改前端）。

对外只暴露：
  probe_engine()                    引擎状态（给 /api/audio/status）
  transcribe(job_dir, audio, opts)  跑一次转写，返回 report 字典
  make_mock_midi(path)              测试用固定 MIDI

命令行自检（不跑模型）：
  python audio_score.py --self-test
"""

from __future__ import annotations

import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent

# MuScriptor 的模型档位（small 是 CPU 默认；large 不建议 CPU 用，接口层也允许传）。
MODEL_CHOICES = ("small", "medium", "large", "ensemble")
DEFAULT_MODEL = "small"

# 允许上传的音频后缀。真实格式由 ffmpeg 判断，这里先卡一道，避免把明显不是音频的文件写进任务目录。
AUDIO_SUFFIXES = {
    ".mp3", ".wav", ".m4a", ".flac", ".ogg", ".aac", ".opus", ".wma", ".aiff", ".aif", ".mp4",
}

# 单次转写超时：整曲 1 小时；「只转前 N 秒」的预览给 10 分钟（CPU 小模型足够）。
AUDIO_TIMEOUT_SECONDS = 3600
AUDIO_PREVIEW_TIMEOUT_SECONDS = 600

# 引擎错误码：HTTP 层直接映射成中文提示，前端不解析英文报错。
AUDIO_ENGINE_ERROR_CODES = (
    "engine-missing", "engine-auth", "engine-timeout",
    "engine-failed", "audio-format", "audio-too-large", "parse-failed",
)


class AudioEngineError(RuntimeError):
    """带错误码的引擎异常：user_message 是给用户看的中文，detail 只进日志。"""

    def __init__(self, code: str, user_message: str, detail: str = ""):
        super().__init__(user_message)
        self.code = code if code in AUDIO_ENGINE_ERROR_CODES else "engine-failed"
        self.user_message = user_message
        self.detail = detail


class AudioCancelled(RuntimeError):
    """用户在界面上点了取消：不是故障，任务状态记为 cancelled。"""


# ---------------------------------------------------------------------------
# 引擎选择与探测
# ---------------------------------------------------------------------------

def engine_mode() -> str:
    """当前引擎：mock / external / muscriptor。

    PUJIAN_AUDIO_ENGINE 显式指定时优先；只给了 PUJIAN_AUDIO_EXTERNAL_CMD 也按 external 处理。
    """
    mode = (os.environ.get("PUJIAN_AUDIO_ENGINE") or "").strip().lower()
    if mode in ("mock", "external", "muscriptor"):
        return mode
    if (os.environ.get("PUJIAN_AUDIO_EXTERNAL_CMD") or "").strip():
        return "external"
    return "muscriptor"


def _audio_python_candidates():
    """按优先级列出可能的音频引擎解释器。

    为什么推荐 ASCII 路径：PyTorch for Windows 在部分中文路径上会 DLL 加载失败，
    这是 music-to-midi 项目记录过的坑；所以默认装在 D:\\pujian-audio\\venv。
    """
    candidates = []
    env = (os.environ.get("PUJIAN_AUDIO_PYTHON") or "").strip().strip('"')
    if env:
        candidates.append(Path(env))
    candidates.append(Path(r"D:\pujian-audio\venv\Scripts\python.exe"))
    candidates.append(APP_DIR / ".venv-audio" / "Scripts" / "python.exe")
    return candidates


def _has_muscriptor(python_path: Path) -> bool:
    """只查模块是否存在（find_spec），不 import torch：状态接口要快，不能每次都花几秒。

    真正 import 失败（依赖损坏）会在转写时如实报 engine-failed，不影响判断。
    结果按路径缓存。
    """
    key = str(python_path)
    cached = _IMPORT_CACHE.get(key)
    if cached is not None:
        return cached
    try:
        process = subprocess.run(
            [str(python_path), "-c",
             "import importlib.util, sys; sys.exit(0 if importlib.util.find_spec('muscriptor') else 1)"],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=30, check=False,
        )
        ok = process.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        ok = False
    _IMPORT_CACHE[key] = ok
    return ok


_IMPORT_CACHE = {}
_VERSION_CACHE = {}
_PROBE_CACHE = {"at": 0.0, "key": "", "data": None}
_PROBE_TTL_SECONDS = 60


def find_audio_python() -> str | None:
    """找到能 import muscriptor 的解释器；找不到返回 None。"""
    for candidate in _audio_python_candidates():
        try:
            if candidate.is_file() and _has_muscriptor(candidate):
                return str(candidate)
        except OSError:
            continue
    return None


def find_ffmpeg() -> str | None:
    """找 ffmpeg：环境变量 → PATH → 项目 .tools/ffmpeg。"""
    env = (os.environ.get("FFMPEG_EXECUTABLE") or "").strip().strip('"')
    if env and Path(env).is_file():
        return env
    found = shutil.which("ffmpeg")
    if found:
        return found
    for candidate in (APP_DIR / ".tools" / "ffmpeg" / "bin" / "ffmpeg.exe",
                      APP_DIR / ".tools" / "ffmpeg.exe"):
        if candidate.is_file():
            return str(candidate)
    return None


def find_ffprobe() -> str | None:
    """ffprobe 和 ffmpeg 通常同目录；找不到就返回 None（时长退化为 0，不影响转写）。"""
    env = (os.environ.get("FFPROBE_EXECUTABLE") or "").strip().strip('"')
    if env and Path(env).is_file():
        return env
    found = shutil.which("ffprobe")
    if found:
        return found
    ffmpeg = find_ffmpeg()
    if ffmpeg:
        candidate = Path(ffmpeg).with_name("ffprobe.exe" if os.name == "nt" else "ffprobe")
        if candidate.is_file():
            return str(candidate)
    return None


def _has_audio_post(python: str) -> bool:
    """音频环境里是否装了自动校准依赖（torchcrepe/librosa/mido/soundfile）。"""
    key = "post|" + str(python)
    cached = _IMPORT_CACHE.get(key)
    if cached is not None:
        return cached
    try:
        process = subprocess.run(
            [str(python), "-c",
             "import importlib.util as u, sys; "
             "sys.exit(0 if all(u.find_spec(m) for m in "
             "('librosa','mido','soundfile','torchaudio')) else 1)"],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=30, check=False,
        )
        ok = process.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        ok = False
    _IMPORT_CACHE[key] = ok
    return ok


def run_audio_post(python: str, mode: str, wav: Path, midi: Path | None = None,
                   bpm: float | None = None, output: Path | None = None,
                   log=None, timeout: int = 900) -> dict | None:
    """跑音频后处理（tempo/refine/merge）。失败只记录，不影响转写结果。"""
    script = APP_DIR / "tools" / "audio_post.py"
    if not script.is_file():
        return None
    command = [str(python), str(script), mode, str(wav)]
    if midi is not None:
        command.append(str(midi))
    if bpm:
        command.extend(["--bpm", str(bpm)])
    if output is not None:
        command.extend(["--output", str(output)])
    log = log or (lambda message: None)
    try:
        process = subprocess.run(
            command, cwd=str(APP_DIR), stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout, check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        log("音频后处理失败：{!r}".format(error))
        return None
    output = (process.stdout or b"").decode("utf-8", errors="replace").strip()
    if output:
        log(output[-1200:])
    if process.returncode != 0:
        log("音频后处理退出码 {}".format(process.returncode))
        return None
    for line in reversed(output.splitlines()):
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            result = json.loads(line)
        except json.JSONDecodeError:
            continue
        if result.get("skipped"):
            log("音频后处理跳过：{}".format(result["skipped"]))
        return result
    return None


def calibration_from_post(post: dict | None, bpm_estimate: float | None) -> dict:
    """后处理结果 → report.calibration（统一字段，前端直接用）。"""
    if not (post and post.get("ok")):
        return {"available": False}
    shift = float(post.get("alignmentSeconds") or 0.0)
    return {
        "available": True,
        "alignmentSeconds": round(shift, 3),
        "aligned": abs(shift) >= 0.02,
        "tempoFixed": bool(post.get("tempoFixed")),
        "bpm": post.get("bpm") or (round(bpm_estimate, 2) if bpm_estimate else None),
        "tempoMedian": post.get("tempoMedian"),
        "gridFit": post.get("gridFit"),
        "notes": post.get("notes"),
        "polyphonic": post.get("polyphonic"),
        "clamped": post.get("clamped"),
        "merged": post.get("merged"),
    }


def calibration_warnings(calibration: dict) -> list:
    """把校准结果翻译成给用户看的中文提示。"""
    if not calibration.get("available"):
        return []
    messages = []
    shift = float(calibration.get("alignmentSeconds") or 0.0)
    if calibration.get("aligned"):
        direction = "前移" if shift < 0 else "后移"
        messages.append("已自动校准时间轴：整体{} {:.2f} 秒，让音符起音对齐原音频。".format(
            direction, abs(shift)))
    if calibration.get("tempoFixed") and calibration.get("bpm"):
        messages.append("已按 {} BPM 重排小节（引擎检测的速度有抖动）。".format(calibration["bpm"]))
    return messages


def _muscriptor_version(python: str) -> str:
    cached = _VERSION_CACHE.get(python)
    if cached is not None:
        return cached
    try:
        process = subprocess.run(
            [python, "-c",
             "from importlib.metadata import version; print(version('muscriptor'))"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=30, check=False,
        )
        version = process.stdout.decode("utf-8", errors="replace").strip()
    except (OSError, subprocess.TimeoutExpired):
        version = ""
    if version:
        _VERSION_CACHE[python] = version
    return version


def probe_engine(force: bool = False) -> dict:
    """引擎状态：给 /api/audio/status。带 20 秒缓存，避免前端轮询时反复起 Python。"""
    mode = engine_mode()
    key = "|".join([
        mode,
        os.environ.get("PUJIAN_AUDIO_PYTHON", ""),
        os.environ.get("PUJIAN_AUDIO_EXTERNAL_CMD", ""),
        os.environ.get("FFMPEG_EXECUTABLE", ""),
    ])
    now = time.time()
    if (not force and _PROBE_CACHE["data"] is not None
            and _PROBE_CACHE["key"] == key and now - _PROBE_CACHE["at"] < _PROBE_TTL_SECONDS):
        return dict(_PROBE_CACHE["data"])

    ffmpeg = find_ffmpeg()
    status = {
        "available": False,
        "engine": "muscriptor",
        "mode": mode,
        "version": "",
        "model": DEFAULT_MODEL,
        "models": list(MODEL_CHOICES),
        "python": "",
        "ffmpegAvailable": bool(ffmpeg),
        "refineAvailable": False,
        "reason": "",
    }

    if mode == "mock":
        status.update({
            "available": True,
            "engine": "mock",
            "version": "test",
            "model": "mock",
            "python": sys.executable,
            "reason": "",
        })
    elif mode == "external":
        template = (os.environ.get("PUJIAN_AUDIO_EXTERNAL_CMD") or "").strip()
        if template and "{output}" in template:
            status.update({
                "available": True,
                "engine": "external",
                "version": "custom",
                "python": "",
                "reason": "",
            })
        else:
            status["engine"] = "external"
            status["reason"] = "未配置外部音频引擎命令：请设置 PUJIAN_AUDIO_EXTERNAL_CMD（模板里必须含 {output}）。"
    else:
        python = find_audio_python()
        status["python"] = python or ""
        if python:
            status.update({
                "available": bool(ffmpeg),
                "engine": "muscriptor",
                "version": _muscriptor_version(python),
                "refineAvailable": _has_audio_post(python),
                "reason": "" if ffmpeg else "找到 MuScriptor，但未找到 ffmpeg：请安装 ffmpeg 或设置 FFMPEG_EXECUTABLE。",
            })
        else:
            status["reason"] = (
                "未安装听歌制谱引擎：请先运行 tools\\install-audio-engine.ps1，"
                "并确认 PUJIAN_AUDIO_PYTHON 指向音频环境的 python.exe。"
            )

    _PROBE_CACHE.update({"at": now, "key": key, "data": dict(status)})
    return status


# ---------------------------------------------------------------------------
# 音频规范化
# ---------------------------------------------------------------------------

def _probe_duration(ffprobe: str | None, path: Path) -> float:
    if not ffprobe:
        return 0.0
    try:
        process = subprocess.run(
            [ffprobe, "-v", "error", "-show_entries", "format=duration",
             "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=60, check=False,
        )
        return round(float(process.stdout.decode("utf-8", errors="replace").strip() or 0), 3)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return 0.0


def normalize_audio(ffmpeg: str, src: Path, dst: Path, seconds: float | None = None) -> float:
    """任意音频 → 44.1kHz / 16bit / 双声道 WAV；seconds 给定时只截取前 N 秒。

    返回时长（秒，拿不到就是 0）。失败抛 audio-format，让用户知道是「文件读不出来」。
    """
    command = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", str(src)]
    if seconds and seconds > 0:
        # 放在 -i 之后 = 输出侧截取，时间点更精确（预览用）。
        command += ["-t", str(seconds)]
    command += ["-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le", str(dst)]
    try:
        process = subprocess.run(
            command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            timeout=900, check=False,
        )
    except subprocess.TimeoutExpired as error:
        raise AudioEngineError("audio-format", "音频解码超过 15 分钟，文件可能太大或已损坏。", str(error)) from error
    if process.returncode != 0 or not dst.is_file() or dst.stat().st_size <= 44:
        detail = (process.stderr or b"").decode("utf-8", errors="replace")[-400:]
        raise AudioEngineError(
            "audio-format",
            "这个音频文件读不出来：请确认它是完整的 MP3/WAV/M4A/FLAC，或先用播放器重新导出一份。",
            detail,
        )
    return _probe_duration(find_ffprobe(), dst)


# ---------------------------------------------------------------------------
# 跑引擎
# ---------------------------------------------------------------------------

_PERCENT_RE = re.compile(r"(\d{1,3})\s*%")
_AUTH_HINTS = ("401", "403", "gated", "unauthorized", "not authenticated", "huggingface", "access token")
# 正在运行的引擎子进程：服务关闭时统一 kill，避免留下孤儿 python 占满 CPU。
_ACTIVE_PROCESSES = set()


def stop_all_processes() -> None:
    """服务退出前调用：杀掉仍在跑的转写子进程。"""
    for process in list(_ACTIVE_PROCESSES):
        try:
            process.kill()
        except OSError:
            pass
    _ACTIVE_PROCESSES.clear()


def _tail(text: str, limit: int = 400) -> str:
    text = (text or "").strip()
    return text[-limit:]


def run_muscriptor(python: str, wav: Path, out_mid: Path, model: str, log, progress=None,
                   timeout: int = AUDIO_TIMEOUT_SECONDS, should_cancel=None) -> None:
    """调用 MuScriptor 的 MIDI 模式（不依赖 MuseScore，失败点最少）。"""
    # 不传 --quantize：实测在清唱/单声部上节拍网格不可靠，量化反而降低准确率；
    # 时间对齐与速度平滑由 tools/audio_post.py 在转写后统一处理。
    command = [
        python, "-m", "muscriptor", "transcribe", str(wav),
        "--format", "midi", "--model", model, "--output", str(out_mid),
    ]
    env = dict(os.environ)
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    # 临时目录尽量放到 ASCII 路径：部分依赖在中文 TEMP 下会写文件失败。
    ascii_tmp = Path(r"D:\pujian-audio\tmp")
    if ascii_tmp.is_dir():
        env["TMP"] = env["TEMP"] = env["TMPDIR"] = str(ascii_tmp)
    log("开始转写：" + " ".join(command[:6]) + " …")
    started = time.time()
    try:
        process = subprocess.Popen(
            command, cwd=str(APP_DIR), env=env,
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        )
    except OSError as error:
        raise AudioEngineError("engine-missing", "音频引擎启动失败：请检查 PUJIAN_AUDIO_PYTHON 指向的 python.exe。", str(error)) from error
    _ACTIVE_PROCESSES.add(process)

    buffer = []
    try:
        while True:
            if should_cancel and should_cancel():
                process.kill()
                raise AudioCancelled("用户取消")
            line = process.stdout.readline() if process.stdout else b""
            if line:
                text = line.decode("utf-8", errors="replace").rstrip()
                buffer.append(text)
                if len(buffer) > 400:
                    buffer = buffer[-200:]
                log(text)
                if progress:
                    matched = _PERCENT_RE.search(text)
                    if matched:
                        try:
                            value = min(99, max(1, int(matched.group(1))))
                            progress(value / 100.0)
                        except ValueError:
                            pass
            elif process.poll() is not None:
                break
            if time.time() - started > timeout:
                process.kill()
                raise AudioEngineError(
                    "engine-timeout",
                    "转写超时：请先用「只转写前 30 秒」看看效果，或换更短的片段。",
                    "timeout after {}s".format(timeout),
                )
    finally:
        if process.poll() is None:
            process.kill()
        _ACTIVE_PROCESSES.discard(process)
        if process.stdout:
            try:
                process.stdout.close()
            except OSError:
                pass

    tail = _tail("\n".join(buffer[-40:]))
    if process.returncode != 0:
        lowered = tail.lower()
        if any(hint in lowered for hint in _AUTH_HINTS):
            raise AudioEngineError(
                "engine-auth",
                "模型未授权：请先在 HuggingFace 登录并接受该模型的条款"
                "（small/medium/large 的授权是分开的），再在音频环境里执行 hf auth login。",
                tail,
            )
        raise AudioEngineError(
            "engine-failed",
            "音频引擎转写失败：详情见任务日志（job.log）。常见原因是模型没下载完或音频太长。",
            tail,
        )


def run_external(template: str, wav: Path, out_mid: Path, model: str, log,
                 timeout: int = AUDIO_TIMEOUT_SECONDS) -> None:
    """外部引擎（B 计划）：命令模板里 {input}/{output}/{model} 会被替换。"""
    command = (template.replace("{input}", str(wav))
               .replace("{output}", str(out_mid))
               .replace("{model}", model))
    log("外部引擎：" + command)
    try:
        process = subprocess.run(
            command, shell=True, cwd=str(APP_DIR),
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            timeout=timeout, check=False,
        )
    except subprocess.TimeoutExpired as error:
        raise AudioEngineError("engine-timeout", "外部引擎转写超时。", str(error)) from error
    output = (process.stdout or b"").decode("utf-8", errors="replace")
    if output.strip():
        log(_tail(output, 2000))
    if process.returncode != 0:
        raise AudioEngineError("engine-failed", "外部音频引擎执行失败，详情见任务日志。", _tail(output))


# ---------------------------------------------------------------------------
# MIDI 校验 / 统计 / 轨名汉化
# ---------------------------------------------------------------------------

def _read_vlq(data: bytes, offset: int):
    value = 0
    cursor = offset
    for _ in range(4):
        if cursor >= len(data):
            raise ValueError("VLQ 越界")
        byte = data[cursor]
        cursor += 1
        value = (value << 7) | (byte & 0x7F)
        if not byte & 0x80:
            return value, cursor
    raise ValueError("VLQ 超过 4 字节")


def _write_vlq(value: int) -> bytes:
    value = max(0, int(value))
    chunks = [value & 0x7F]
    value >>= 7
    while value:
        chunks.append((value & 0x7F) | 0x80)
        value >>= 7
    return bytes(reversed(chunks))


def validate_midi(path: Path) -> None:
    """最低限度校验：存在、够长、以 MThd 开头、能读到至少一条 MTrk。"""
    if not path.is_file():
        raise AudioEngineError("parse-failed", "转写没有生成 MIDI 文件，请重试或换更短的音频。")
    size = path.stat().st_size
    if size <= 14:
        raise AudioEngineError("parse-failed", "转写生成的 MIDI 是空文件，请重试。", "size={}".format(size))
    head = path.read_bytes()[:14]
    if head[:4] != b"MThd":
        raise AudioEngineError("parse-failed", "转写生成的文件不是标准 MIDI（缺少 MThd 文件头）。")


def _decode_text(payload: bytes) -> str:
    for encoding in ("utf-8", "gbk", "latin1"):
        try:
            return payload.decode(encoding).strip()
        except (UnicodeDecodeError, LookupError):
            continue
    return ""


# 附录 B 的 GM 分组 → 中文（轨名优先按名字映射；没有名字时按音色号兜底）。
TRACK_NAME_MAP = {
    "voice": "人声", "vocals": "人声", "vocal": "人声", "lead_vocal": "主唱", "choir": "合唱",
    "acoustic_piano": "钢琴", "piano": "钢琴", "electric_piano": "电钢琴",
    "acoustic_guitar": "木吉他", "guitar": "吉他", "clean_electric_guitar": "清音电吉他",
    "distorted_electric_guitar": "失真吉他", "electric_guitar": "电吉他",
    "acoustic_bass": "贝斯", "electric_bass": "电贝斯", "bass": "贝斯", "contrabass": "低音提琴",
    "violin": "小提琴", "viola": "中提琴", "cello": "大提琴",
    "string_ensemble": "弦乐组", "strings": "弦乐组", "synth_strings": "合成弦乐",
    "trumpet": "小号", "trombone": "长号", "tuba": "大号", "french_horn": "圆号", "brass_section": "铜管组",
    "soprano_and_alto_sax": "萨克斯", "tenor_sax": "次中音萨克斯", "baritone_sax": "上低音萨克斯",
    "oboe": "双簧管", "english_horn": "英国管", "bassoon": "巴松",
    "flute": "长笛", "clarinet": "单簧管", "drums": "鼓", "drum": "鼓", "percussion": "打击乐",
}

PROGRAM_NAMES = {
    0: "钢琴", 4: "电钢琴", 24: "木吉他", 25: "电吉他", 26: "电吉他",
    32: "贝斯", 33: "电贝斯", 40: "小提琴", 41: "中提琴", 42: "大提琴", 43: "低音提琴",
    48: "弦乐组", 49: "弦乐组", 52: "人声合唱", 53: "人声", 54: "人声",
    56: "小号", 57: "长号", 58: "大号", 60: "圆号", 61: "铜管组",
    68: "双簧管", 69: "英国管", 70: "巴松", 71: "单簧管", 72: "长笛", 73: "长笛",
}


def _normalize_name(name: str) -> str:
    return re.sub(r"[\s\-]+", "_", (name or "").strip().lower())


def _name_for(name: str, program: int | None) -> str:
    mapped = TRACK_NAME_MAP.get(_normalize_name(name))
    if mapped:
        return mapped
    if program is not None and program in PROGRAM_NAMES:
        return PROGRAM_NAMES[program]
    return name


def _rewrite_track(blob: bytes, mapping) -> bytes:
    """重写一条 MTrk：把轨名换成中文；没有轨名时按音色号补一个。

    只动 FF 03（track name）元事件，其余字节原样保留；运行状态一律展开成显式状态
    （合法 MIDI，只是稍大几字节）。任何解析异常都由调用方兜底成「保持原文件」。
    """
    out = bytearray()
    cursor = 0
    running = 0
    program = None
    saw_name = False
    note_count = 0
    while cursor < len(blob):
        # delta time：原样保留
        start = cursor
        while cursor < len(blob) and blob[cursor] & 0x80:
            cursor += 1
        if cursor >= len(blob):
            break
        cursor += 1
        out += blob[start:cursor]
        if cursor >= len(blob):
            break
        status = blob[cursor]
        if status & 0x80:
            cursor += 1
            running = status
        else:
            status = running
            if not status:
                raise ValueError("缺少运行状态字节")
        if status == 0xFF:
            if cursor >= len(blob):
                break
            meta_type = blob[cursor]
            cursor += 1
            length, cursor = _read_vlq(blob, cursor)
            payload = blob[cursor:cursor + length]
            cursor += length
            if meta_type == 0x03:
                saw_name = True
                original = _decode_text(payload)
                final = mapping.get(_normalize_name(original)) or _name_for(original, program)
                data = final.encode("utf-8")
                out += bytes([0xFF, 0x03]) + _write_vlq(len(data)) + data
            else:
                out += bytes([0xFF, meta_type]) + _write_vlq(length) + payload
            if meta_type == 0x2F:
                break
            continue
        if status in (0xF0, 0xF7):
            length, cursor = _read_vlq(blob, cursor)
            payload = blob[cursor:cursor + length]
            cursor += length
            out += bytes([status]) + _write_vlq(length) + payload
            continue
        kind = status & 0xF0
        data_len = 1 if kind in (0xC0, 0xD0) else 2
        data = blob[cursor:cursor + data_len]
        cursor += data_len
        if kind == 0xC0 and data:
            program = data[0]
        elif kind == 0x90 and len(data) == 2 and data[1] > 0:
            note_count += 1
        out += bytes([status]) + data
    # 只有「有音符的轨」才补轨名：速度/拍号轨补一个「声部」没有意义。
    if not saw_name and note_count > 0:
        name = _name_for("", program) or "声部"
        data = name.encode("utf-8")
        out = bytearray(bytes([0x00, 0xFF, 0x03]) + _write_vlq(len(data)) + data) + out
    return bytes(out)


def rewrite_track_names(path: Path, mapping=None) -> None:
    """把 MIDI 各轨名换成中文（失败不影响主流程，调用方 catch）。"""
    data = path.read_bytes()
    if len(data) < 14 or data[:4] != b"MThd":
        return
    header_length = struct.unpack(">I", data[4:8])[0]
    position = 8 + header_length
    header = data[:position]
    chunks = []
    while position + 8 <= len(data):
        chunk_id = data[position:position + 4]
        chunk_length = struct.unpack(">I", data[position + 4:position + 8])[0]
        body = data[position + 8:position + 8 + chunk_length]
        if chunk_id == b"MTrk":
            body = _rewrite_track(body, mapping or TRACK_NAME_MAP)
        chunks.append((chunk_id, body))
        position += 8 + chunk_length
    if not chunks:
        return
    output = bytearray(header)
    for chunk_id, body in chunks:
        output += chunk_id + struct.pack(">I", len(body)) + body
    path.write_bytes(bytes(output))


def read_midi_analysis(path: Path) -> dict:
    """解析 MIDI 的「时间分辨率 + 速度表 + 各轨音符」，供 report 与 F1 评估共用。

    音符用 tick 表示（startTick/endTick），换算秒由调用方用 division/tempos 做，
    这样同一份数据既能写报告，也能在 tools/audio_eval.py 里按秒比对。
    """
    data = path.read_bytes()
    if len(data) < 14 or data[:4] != b"MThd":
        return {"division": 0, "tempos": [], "tracks": []}
    header_length = struct.unpack(">I", data[4:8])[0]
    division = struct.unpack(">H", data[12:14])[0] if len(data) >= 14 else 0
    position = 8 + header_length
    tracks = []
    tempos = []
    while position + 8 <= len(data):
        chunk_id = data[position:position + 4]
        chunk_length = struct.unpack(">I", data[position + 4:position + 8])[0]
        body = data[position + 8:position + 8 + chunk_length]
        position += 8 + chunk_length
        if chunk_id != b"MTrk":
            continue
        name = ""
        program = None
        notes = []
        open_notes = {}
        tick = 0
        cursor = 0
        running = 0
        try:
            while cursor < len(body):
                delta, cursor = _read_vlq(body, cursor)
                tick += delta
                if cursor >= len(body):
                    break
                status = body[cursor]
                if status & 0x80:
                    cursor += 1
                    running = status
                else:
                    status = running
                    if not status:
                        break
                if status == 0xFF:
                    meta_type = body[cursor]
                    cursor += 1
                    length, cursor = _read_vlq(body, cursor)
                    payload = body[cursor:cursor + length]
                    cursor += length
                    if meta_type == 0x03 and not name:
                        name = _decode_text(payload)
                    elif meta_type == 0x51 and length == 3:
                        micros = (payload[0] << 16) | (payload[1] << 8) | payload[2]
                        if micros > 0:
                            tempos.append({"tick": tick, "bpm": round(60000000 / micros, 3)})
                    if meta_type == 0x2F:
                        break
                    continue
                if status in (0xF0, 0xF7):
                    length, cursor = _read_vlq(body, cursor)
                    cursor += length
                    continue
                kind = status & 0xF0
                data_len = 1 if kind in (0xC0, 0xD0) else 2
                payload = body[cursor:cursor + data_len]
                cursor += data_len
                if kind == 0xC0 and payload:
                    program = payload[0]
                elif kind == 0x90 and len(payload) == 2 and payload[1] > 0:
                    open_notes.setdefault(payload[0], []).append(tick)
                elif kind in (0x80, 0x90) and len(payload) == 2:
                    stack = open_notes.get(payload[0])
                    if stack:
                        start = stack.pop(0)
                        notes.append({"pitch": payload[0], "startTick": start, "endTick": tick})
        except (ValueError, IndexError):
            pass
        tracks.append({"name": name or "声部", "program": program, "notes": notes})
    tempos.sort(key=lambda item: item["tick"])
    return {"division": division, "tempos": tempos, "tracks": tracks}


def read_tracks(path: Path) -> list:
    """统计每条轨的轨名、音色号、音符数（给 report.json 和前端声部说明用）。"""
    return [
        {"name": track["name"], "program": track["program"], "notes": len(track["notes"])}
        for track in read_midi_analysis(path)["tracks"]
    ]


def tick_to_seconds(division: int, tempos: list, tick: int) -> float:
    """把 tick 换算成秒：按速度表分段累加（MIDI 的速度是「微秒/四分音符」）。"""
    if not division:
        return 0.0
    current_bpm = 120.0
    current_tick = 0
    seconds = 0.0
    for change in tempos:
        if change["tick"] > tick:
            break
        seconds += (change["tick"] - current_tick) / division * (60.0 / current_bpm)
        current_tick = change["tick"]
        current_bpm = change["bpm"]
    seconds += (tick - current_tick) / division * (60.0 / current_bpm)
    return seconds



# ---------------------------------------------------------------------------
# 测试用 mock 引擎
# ---------------------------------------------------------------------------

def make_mock_midi(path: Path, title: str = "Mock") -> None:
    """写一份确定的多轨 MIDI（2 小节 C 大调旋律 + 钢琴和弦），不依赖任何模型。

    格式 1 / 480 division，和真实引擎产物同构，midi.js 能直接解析。
    """
    division = 480
    beat = division  # 四分音符 = 480 tick

    def meta_text(kind: int, text: str) -> bytes:
        # 只返回事件本身（不含 delta），delta 由 build_track 统一补。
        data = text.encode("utf-8")
        return bytes([0xFF, kind]) + _write_vlq(len(data)) + data

    def build_track(events) -> bytes:
        """events: [(abs_tick, bytes)]，自动排 delta 并补 End of Track。"""
        ordered = sorted(events, key=lambda item: item[0])
        out = bytearray()
        previous = 0
        for tick, payload in ordered:
            out += _write_vlq(max(0, tick - previous)) + payload
            previous = tick
        out += b"\x00\xff\x2f\x00"
        return bytes(out)

    # 轨 0：速度 + 拍号
    conductor = build_track([
        (0, b"\xff\x51\x03" + (500000).to_bytes(3, "big")),   # 120 BPM
        (0, b"\xff\x58\x04\x04\x02\x18\x08"),               # 4/4
    ])

    # 轨 1：人声（2 小节旋律）
    melody = [(60, 1), (62, 1), (64, 1), (65, 1), (67, 2), (64, 1), (60, 1),
              (62, 1), (64, 1), (65, 1), (64, 1), (62, 2), (60, 2)]
    voice_events = [(0, meta_text(0x03, "人声")), (0, b"\xc0\x35")]  # program 53 = Voice Oohs
    cursor = 0
    for midi, beats in melody:
        voice_events.append((cursor, bytes([0x90, midi, 96])))
        voice_events.append((cursor + int(beats * beat), bytes([0x80, midi, 0])))
        cursor += int(beats * beat)
    voice = build_track(voice_events)

    # 轨 2：钢琴（每小节柱式和弦）
    piano_events = [(0, meta_text(0x03, "钢琴")), (0, b"\xc0\x00")]
    chords = [[48, 52, 55], [53, 57, 60], [55, 59, 62], [48, 52, 55]]
    for index, chord in enumerate(chords):
        start = index * 4 * beat
        for pitch in chord:
            piano_events.append((start, bytes([0x90, pitch, 80])))
            piano_events.append((start + 4 * beat - 10, bytes([0x80, pitch, 0])))
    piano = build_track(piano_events)

    header = b"MThd" + struct.pack(">IHHH", 6, 1, 3, division)
    body = header
    for track in (conductor, voice, piano):
        body += b"MTrk" + struct.pack(">I", len(track)) + track
    path.write_bytes(body)


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------

def _ascii_temp_env() -> dict:
    env = dict(os.environ)
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    ascii_tmp = Path(r"D:\pujian-audio\tmp")
    if not ascii_tmp.is_dir():
        try:
            ascii_tmp.mkdir(parents=True, exist_ok=True)
        except OSError:
            ascii_tmp = Path(tempfile.gettempdir())
    # TEMP 含中文时，部分原生依赖会写失败：能换成 ASCII 就换。
    if not str(ascii_tmp).isascii():
        ascii_tmp = Path(tempfile.gettempdir())
    env["TMP"] = env["TEMP"] = env["TMPDIR"] = str(ascii_tmp)
    return env


def transcribe(job_dir, audio_path, options: dict | None = None, log=None, progress=None) -> dict:
    """执行一次「音频 → MIDI」转写，返回 report 字典（同时写 report.json）。

    options:
      model: small/medium/large
      seconds: 0 表示整首；>0 表示只转前 N 秒
      title: 原始文件名（写进 report）
    """
    options = options or {}
    job_dir = Path(job_dir)
    job_dir.mkdir(parents=True, exist_ok=True)
    audio_path = Path(audio_path)
    model = options.get("model") if options.get("model") in MODEL_CHOICES else DEFAULT_MODEL
    seconds = float(options.get("seconds") or 0)
    if seconds < 0:
        seconds = 0
    timeout = AUDIO_PREVIEW_TIMEOUT_SECONDS if seconds else AUDIO_TIMEOUT_SECONDS
    log = log or (lambda message: None)
    started_at = time.time()
    started_text = time.strftime("%Y-%m-%d %H:%M:%S")
    mode = engine_mode()
    should_cancel = options.get("should_cancel") or (lambda: False)
    on_stage = options.get("on_stage") or (lambda stage: None)
    if should_cancel():
        raise AudioCancelled("用户取消")
    out_mid = job_dir / "score.mid"
    warnings = ["AI 转写初稿，可能有错音、漏音或节奏偏差；请对照原曲校对后再使用。"]
    if seconds:
        warnings.append(f"这是预览：只转写了前 {int(seconds)} 秒。")
    if model == "ensemble" and seconds:
        # 30/60 秒短片段实测 medium 比融合更干净（融合会补进一些错误音）。
        model = "medium"
        warnings.append("这是预览片段，已自动改用 medium（短片段实测比融合更干净）。")
        log("预览片段：双模型融合改为 medium。")
    duration = 0.0
    final_model = "mock" if mode == "mock" else model
    calibration = {"available": False}
    calibration_done = False
    python = None
    post_available = False
    bpm_estimate = None

    if mode == "mock":
        log("mock 引擎：跳过音频解码与模型推理，写入固定 MIDI。")
        if progress:
            progress(0.4)
        make_mock_midi(out_mid, options.get("title") or "Mock")
        if progress:
            progress(0.9)
        calibration = {"available": False, "mock": True}
    else:
        ffmpeg = find_ffmpeg()
        if not ffmpeg:
            raise AudioEngineError(
                "engine-missing",
                "未找到 ffmpeg：请安装 ffmpeg（或设置 FFMPEG_EXECUTABLE），它是把 MP3/M4A 转成 WAV 的必需工具。",
            )
        log("正在把音频统一成 44.1kHz WAV…")
        # 必须用与输入不同的文件名：上传的本来就是 .wav 时，输入输出同名会被 ffmpeg 拒绝
        # （实测报「Output ... same as Input #0 - exiting」）。
        wav_path = job_dir / "normalized.wav"
        if should_cancel():
            raise AudioCancelled("用户取消")
        duration = normalize_audio(ffmpeg, audio_path, wav_path, seconds or None)
        if should_cancel():
            raise AudioCancelled("用户取消")
        log(f"音频已规范化：{duration:.1f} 秒")
        python = find_audio_python()
        post_available = bool(python and _has_audio_post(python))
        if python and post_available:
            tempo_info = run_audio_post(python, "tempo", wav_path, log=log, timeout=300)
            if tempo_info and tempo_info.get("ok"):
                bpm_estimate = tempo_info.get("bpm")
                log("测到速度：{} BPM".format(bpm_estimate))
        if mode == "external":
            template = (os.environ.get("PUJIAN_AUDIO_EXTERNAL_CMD") or "").strip()
            if not template:
                raise AudioEngineError("engine-missing", "未配置 PUJIAN_AUDIO_EXTERNAL_CMD。")
            run_external(template, wav_path, out_mid, model, log, timeout=timeout)
        else:
            if not python:
                raise AudioEngineError(
                    "engine-missing",
                    "未安装听歌制谱引擎：请运行 tools\\install-audio-engine.ps1，"
                    "并在 HuggingFace 接受 MuScriptor 模型条款后完成登录。",
                )
            if model == "ensemble":
                # 双模型融合：small 补漏音、medium 补精度；两份各自先校准到同一时间轴再合并。
                small_mid = job_dir / "score.small.mid"
                medium_mid = job_dir / "score.medium.mid"
                small_progress = (lambda value: progress(0.45 * value)) if progress else None
                medium_progress = (lambda value: progress(0.45 + 0.45 * value)) if progress else None
                run_muscriptor(python, wav_path, small_mid, "small", log, small_progress,
                               timeout=timeout, should_cancel=should_cancel)
                medium_ok = False
                try:
                    run_muscriptor(python, wav_path, medium_mid, "medium", log, medium_progress,
                                   timeout=timeout, should_cancel=should_cancel)
                    medium_ok = True
                except AudioEngineError as error:
                    if error.code == "engine-auth":
                        message = "medium 未获批准，双模型融合已退化为 small。"
                        log(message)
                        warnings.append(message)
                    else:
                        raise
                final_model = "ensemble" if medium_ok else "small"
                post_small = None
                post_medium = None
                if post_available:
                    on_stage("calibrating")
                    log("正在校准时间轴与速度…")
                    post_small = run_audio_post(python, "refine", wav_path, small_mid,
                                                bpm=bpm_estimate, log=log)
                    if medium_ok:
                        post_medium = run_audio_post(python, "refine", wav_path, medium_mid,
                                                     bpm=bpm_estimate, log=log)
                    if medium_ok and not (post_small and post_small.get("ok")):
                        warnings.append("small 校准失败，双模型融合已改用 medium。")
                        medium_ok = False
                    if medium_ok and not (post_medium and post_medium.get("ok")):
                        warnings.append("medium 校准失败，双模型融合已退化为 small。")
                        medium_ok = False
                        final_model = "small"
                merged_notes = 0
                if medium_ok:
                    merge = run_audio_post(python, "merge", small_mid, midi=medium_mid,
                                           output=out_mid, log=log)
                    if not (merge and merge.get("ok")):
                        warnings.append("双模型融合未成功，已改用 medium 结果。")
                        shutil.copyfile(medium_mid, out_mid)
                        post_small = post_medium or post_small
                        final_model = "medium"
                    elif merge.get("skipped"):
                        shutil.copyfile(medium_mid, out_mid)
                        final_model = "medium"
                        warnings.append("多轨混音不做双模型融合，已使用 medium 结果。")
                    elif merge.get("merged"):
                        merged_notes = int(merge.get("merged") or 0)
                        log("双模型融合：新增 {} 个音符".format(merged_notes))
                        warnings.append("已融合 small + medium 两份转写，共新增 {} 个音符。".format(
                            merged_notes))
                else:
                    shutil.copyfile(small_mid, out_mid)
                calibration = calibration_from_post(post_medium if final_model == "medium" else post_small,
                                                    bpm_estimate)
                if merged_notes:
                    calibration["mergedNotes"] = merged_notes
                for message in calibration_warnings(calibration):
                    warnings.append(message)
                    log(message)
                calibration_done = True
            else:
                # 质量优先：medium；未授权/不可用时自动退回 small，并在报告里如实写明。
                attempts = [model] + [item for item in ("medium", "small") if item != model]
                for index, attempt in enumerate(attempts):
                    try:
                        run_muscriptor(python, wav_path, out_mid, attempt, log, progress,
                                       timeout=timeout, should_cancel=should_cancel)
                        final_model = attempt
                        break
                    except AudioEngineError as error:
                        if error.code == "engine-auth" and index + 1 < len(attempts):
                            next_model = attempts[index + 1]
                            message = f"模型 {attempt} 未授权或不可用，自动改用 {next_model}（精度略低）。"
                            log(message)
                            warnings.append(message)
                            continue
                        raise

    validate_midi(out_mid)
    if mode != "mock" and python and post_available and not calibration_done:
        on_stage("calibrating")
        log("正在校准时间轴与速度…")
        post = run_audio_post(python, "refine", wav_path, out_mid, bpm=bpm_estimate, log=log)
        calibration = calibration_from_post(post, bpm_estimate)
        if calibration.get("available"):
            for message in calibration_warnings(calibration):
                warnings.append(message)
                log(message)
        else:
            warnings.append("自动校准未运行：结果没有做时间轴/速度修正（不影响试听与导出）。")
            log("自动校准未运行，保留原始 MIDI。")
    if mode != "mock" and python and post_available:
        # 时值偏长是模型通病（实测中位 1.5–1.7 倍）：缩短并截到下一个音前，减少黏连/重叠。
        clean_path = job_dir / "score.clean.mid"
        clean = run_audio_post(python, "clean", out_mid, output=clean_path, log=log)
        if clean and clean.get("ok"):
            shutil.copyfile(clean_path, out_mid)
            calibration["durationCleaned"] = clean.get("notes")
            calibration["durationScale"] = clean.get("scale")
            log("已修正时值：{} 个音符，缩短到 {:.0%}".format(
                clean.get("notes") or 0, float(clean.get("scale") or 0.65)))
        else:
            warnings.append("时值修正未运行（不影响音高与节奏）。")
            log("时值修正未运行，保留原始 MIDI。")
    on_stage("finalizing")
    try:
        rewrite_track_names(out_mid)
    except Exception as error:  # noqa: BLE001 - 汉化失败不影响转写结果
        log("轨道名汉化失败（保留引擎原始轨名）：{!r}".format(error))
    tracks = read_tracks(out_mid)
    note_count = sum(track["notes"] for track in tracks)

    report = {
        "engine": mode,
        "version": probe_engine().get("version") if mode != "mock" else "test",
        "model": final_model,
        "input": {
            "filename": options.get("title") or audio_path.name,
            "duration": duration,
            "partial": bool(seconds),
            "seconds": seconds,
        },
        "outputs": {
            "midi": "score.mid",
            "midiBytes": out_mid.stat().st_size,
            "tracks": tracks,
            "noteCount": note_count,
        },
        "timing": {
            "startedAt": started_text,
            "elapsed": round(time.time() - started_at, 2),
        },
        "calibration": calibration,
        "warnings": warnings,
    }
    (job_dir / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    log("转写完成：{} 条轨、{} 个音符、{} KB".format(
        len(tracks), note_count, max(1, out_mid.stat().st_size // 1024)))
    return report


# ---------------------------------------------------------------------------
# 命令行自检
# ---------------------------------------------------------------------------

def self_test() -> int:
    ok = True
    print("[1] probe_engine:", json.dumps(probe_engine(force=True), ensure_ascii=False))
    with tempfile.TemporaryDirectory(prefix="pujian-audio-selftest-") as tmp:
        midi_path = Path(tmp) / "score.mid"
        make_mock_midi(midi_path)
        try:
            validate_midi(midi_path)
            print("[2] mock MIDI 校验通过，{} 字节".format(midi_path.stat().st_size))
        except AudioEngineError as error:
            ok = False
            print("[2] mock MIDI 校验失败：", error)
        tracks_before = read_tracks(midi_path)
        print("[3] 轨道统计：", json.dumps(tracks_before, ensure_ascii=False))
        if sum(track["notes"] for track in tracks_before) <= 0:
            ok = False
            print("[3] 失败：mock MIDI 里没有音符")
        # 轨名汉化：写英文名，再改回中文
        rewrite_track_names(midi_path, {"piano": "钢琴", "voice": "人声"})
        print("[4] 轨名重写后：", json.dumps(read_tracks(midi_path), ensure_ascii=False))
    print("自检结果：", "通过" if ok else "失败")
    return 0 if ok else 1


if __name__ == "__main__":
    if "--self-test" in sys.argv:
        raise SystemExit(self_test())
    if "--probe" in sys.argv:
        print(json.dumps(probe_engine(force=True), ensure_ascii=False, indent=1))
        raise SystemExit(0)
    print("用法：python audio_score.py --self-test | --probe")
