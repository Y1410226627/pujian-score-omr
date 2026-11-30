from concurrent.futures import ThreadPoolExecutor
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlsplit
import io
import base64
import binascii
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import webbrowser
import zipfile

import audio_score


PROJECT_DIR = Path(__file__).resolve().parent

# 页面代码版本号的唯一来源是 app.js 里的 `const APP_BUILD = "..."`。
# 服务端在请求时现读一次（文件只有几百 KB，开销可忽略），保证两边永远不会写歪。
APP_BUILD_RE = re.compile(r'APP_BUILD\s*=\s*"([^"]+)"')


def read_app_build():
    """读 app.js 里的版本号；读不到时返回空串（旧版 app.js 没有这个常量）。"""
    try:
        source = (PROJECT_DIR / "app.js").read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    matched = APP_BUILD_RE.search(source)
    return matched.group(1) if matched else ""

MAX_IMAGE_BYTES = 25 * 1024 * 1024
MAX_MUSICXML_BYTES = 50 * 1024 * 1024
# 整本识别（多页一次交给 Audiveris）：页数上限与请求体上限。
# 页数上限 64：客户端会把「系统裁片」也走同一个批量接口，一整本缩编谱常有 40–60 个系统；
# 把整本系统图并成一批能少起一整组 Audiveris 进程（每组约 5 秒），所以上限放宽到 64，
# 真正防请求过大的是下面的 64 MB 体积上限。
# 16 页 × 约 1.5 MB 的 PNG（base64 后约 2 MB）= 约 32 MB，所以给到 64 MB 余量。
MAX_BATCH_PAGES = 64
MAX_BATCH_BYTES = 64 * 1024 * 1024
# 整本识别的总超时：Audiveris 实测约 2.5–5 秒/页（一 JVM 多页），64 页给到 20 分钟。
MAX_BATCH_SECONDS = 1200
# 整本简谱识别：实测约 0.1 秒/页，64 页理论上几秒，给 5 分钟足够。
MAX_JIANPU_BATCH_SECONDS = 300

# ---- 听歌制谱（音频 → 多轨 MIDI）----
# 单文件上限 120 MB：一首 5 分钟的无损 WAV 约 50 MB，128kbps MP3 只有约 5 MB；
# 120 MB 足够覆盖常见场景，又能防止误传超长录音把磁盘写满。
MAX_AUDIO_BYTES = 120 * 1024 * 1024
# 产物保留 6 小时（用户可能一边听一边改谱）；过期后由接口请求顺手清理。
AUDIO_JOB_TTL_SECONDS = 6 * 3600
AUDIO_JOB_ROOT = PROJECT_DIR / ".cache" / "audio" / "jobs"
# 同一时刻只跑一首：CPU 推理本来就吃满核心，并发只会让两首都变慢。
# 用 daemon 线程而不是线程池：用户关掉服务窗口时能立刻退出，
# 不会被一个正在跑的长任务拖住（子进程由 audio_score.stop_all_processes 统一 kill）。
AUDIO_JOBS = {}
AUDIO_JOB_LOCK = threading.Lock()
# 产物白名单：只允许取这几个名字，其余一律 404（防目录穿越）。
AUDIO_ARTIFACTS = {
    "score.mid": "audio/midi",
    "report.json": "application/json; charset=utf-8",
}


def read_musicxml_from_mxl(mxl_path):
    """从 Audiveris 导出的 .mxl 里取出 MusicXML 文本。

    成功返回 XML 字符串；失败返回 `(HTTP 状态码, 响应体)` 二元组，
    让单页/整本两条路径都能复用同一套错误处理。
    """
    try:
        with zipfile.ZipFile(mxl_path) as archive:
            members = [name for name in archive.namelist()
                       if name.lower().endswith((".xml", ".musicxml")) and "meta-inf" not in name.lower()]
            if not members:
                return (422, {"error": "Audiveris 导出的文件里没有找到 MusicXML。", "engine": "audiveris"})
            return archive.read(members[0]).decode("utf-8-sig")
    except zipfile.BadZipFile:
        return (422, {"error": "Audiveris 导出的压缩文件已损坏。", "engine": "audiveris"})
    except (OSError, UnicodeDecodeError, KeyError):
        return (422, {"error": "Audiveris 导出的 MusicXML 无法读取。", "engine": "audiveris"})


# 只允许直接暴露给浏览器的静态资源后缀。.py/.bat/.exe/.pth 等一律不可下载。
ALLOWED_SUFFIXES = {
    ".html", ".htm", ".css", ".js", ".mjs", ".json", ".md",
    ".svg", ".ico", ".png", ".webmanifest", ".mp3", ".wav", ".ogg",
    # WebAssembly 模块：MP3 编码器用的是 wasm 版 LAME（vendor/wasm-mp3/mp3.wasm）。
    ".wasm",
    # 乐谱字形字体（VexFlow 的 Bravura 等）。缺了这些，符头会退化成黑色方块。
    ".woff2", ".woff", ".ttf", ".otf",
}
# 这些目录里含有源码、虚拟环境、模型与依赖，任何情况下都不应通过 HTTP 暴露。
DENIED_SEGMENTS = {".venv", ".venv-audio", ".git", "node_modules", "__pycache__", "tests", ".cache",
                   ".workbuddy-ai", "deliverables"}
ALLOWED_HOSTS = {"127.0.0.1", "localhost", "::1"}

def read_tempo_marks_from_pdf(pdf_bytes):
    """从 PDF 文字层读速度标记（♩=138 这类），返回 [{page, bpm, bar}]。

    制谱软件导出的 PDF 把速度记号写成普通文字，位置与数值都精确，比 OCR 可靠得多；
    拿不到文字层（扫描件）时返回 []，由调用方回退到 OCR。
    """
    try:
        sys.path.insert(0, str(PROJECT_DIR / "tools"))
        import pdf_tempo_marks  # noqa: F401
    except Exception as error:  # noqa: BLE001
        print("[pujian] PDF 速度读取不可用：{!r}".format(error))
        return []
    try:
        with tempfile.TemporaryDirectory(prefix="pujian-tempo-") as tmp:
            pdf_path = Path(tmp) / "score.pdf"
            pdf_path.write_bytes(pdf_bytes)
            marks = pdf_tempo_marks.extract(pdf_path)
        # 只保留带小节号的（位置才有意义）；没有小节号的由调用方按顺序兜底
        return [{"page": mark["page"], "bpm": mark["bpm"], "bar": mark.get("bar")}
                for mark in marks]
    except Exception as error:  # noqa: BLE001
        print("[pujian] PDF 速度标记读取失败：{!r}".format(error))
        return []


def read_pdf_layout_from_pdf(pdf_bytes):
    """从 PDF 文字层读「排版信息」：声部标签、印刷小节号、拍号字形。

    逐系统识别要用它把「这一行是第几小节开始」「哪几个小节转拍号」对齐；
    文字层拿不到（扫描件/图片型 PDF）时返回空结构，由调用方退回按识别结果推断。
    """
    try:
        sys.path.insert(0, str(PROJECT_DIR / "tools"))
        import pdf_score_layout  # noqa: F401
    except Exception as error:  # noqa: BLE001
        print("[pujian] PDF 排版读取不可用：{!r}".format(error))
        return {"pages": []}
    try:
        with tempfile.TemporaryDirectory(prefix="pujian-layout-") as tmp:
            pdf_path = Path(tmp) / "score.pdf"
            pdf_path.write_bytes(pdf_bytes)
            return pdf_score_layout.extract_layout(pdf_path)
    except Exception as error:  # noqa: BLE001
        print("[pujian] PDF 排版读取失败：{!r}".format(error))
        return {"pages": []}


def handle_pdf_layout_request(handler):
    """POST /api/omr/pdf-layout：接收 PDF 字节，返回文字层里的排版信息。"""
    try:
        length = int(handler.headers.get("Content-Length", "0"))
    except ValueError:
        length = 0
    if length <= 0 or length > MAX_MUSICXML_BYTES:
        handler.send_json(413, {"error": "PDF 数据为空或超过上限。"})
        return
    try:
        payload = handler.rfile.read(length)
    except Exception:  # noqa: BLE001
        handler.send_json(400, {"error": "PDF 数据未完整接收。"})
        return
    if not payload.startswith(b"%PDF-"):
        handler.send_json(400, {"error": "这不是 PDF 文件。"})
        return
    layout = read_pdf_layout_from_pdf(payload)
    handler.send_json(200, {"pages": layout.get("pages", [])})


MUSESCORE_TIMEOUT_SECONDS = 90
# 同一时刻只跑一个 MuseScore 排版：两个实例同时启动会抢同一份用户配置/日志（偶发启动失败）。
MUSESCORE_SLOT = threading.Lock()
MUSESCORE_QUEUE_WAIT_SECONDS = 60


def find_musescore():
    """找本机 MuseScore（只用来把 MusicXML 排版成五线谱 PDF，不参与识谱）。

    为什么需要它：MIDI 导入后「乐谱预览」要显示真正的五线谱，而排版引擎自己写太贵；
    MuseScore 4/3 都支持命令行 `MuseScore4.exe -o 输出.pdf 输入.musicxml` 无头排版（实测 1–2 秒）。
    找不到时不影响导入：前端会降级成「只有旋律工作台的音符/播放 + MusicXML 导出」，并明确提示原因。
    """
    configured = os.environ.get("MUSESCORE_EXECUTABLE", "").strip()
    if configured:
        configured_path = Path(configured).expanduser()
        if configured_path.is_file():
            return str(configured_path.resolve())
        resolved = shutil.which(configured)
        if resolved:
            return resolved
    candidates = []
    # 项目自带的便携版（和 Audiveris 一样放在 .tools 下，方便整包拷到别的电脑）
    for name in ("MuseScore4.exe", "MuseScore3.exe", "mscore", "musescore4"):
        candidates.extend((
            PROJECT_DIR / ".tools" / "musescore" / name,
            PROJECT_DIR / ".tools" / "musescore" / "bin" / name,
        ))
    if os.name == "nt":
        for base in (os.environ.get("ProgramFiles"), os.environ.get("ProgramFiles(x86)"), os.environ.get("LOCALAPPDATA")):
            if not base:
                continue
            candidates.extend((
                Path(base) / "MuseScore 4" / "bin" / "MuseScore4.exe",
                Path(base) / "MuseScore 3" / "bin" / "MuseScore3.exe",
                Path(base) / "Programs" / "MuseScore 4" / "bin" / "MuseScore4.exe",
            ))
    else:
        candidates.extend((
            Path("/Applications/MuseScore 4.app/Contents/MacOS/mscore"),
            Path("/Applications/MuseScore 3.app/Contents/MacOS/mscore"),
            Path("/usr/bin/musescore4"),
            Path("/usr/bin/mscore"),
            Path("/usr/local/bin/musescore4"),
        ))
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    return shutil.which("MuseScore4") or shutil.which("musescore4") or shutil.which("mscore")


def render_musicxml_pdf(musicxml):
    """MusicXML 文本 → 五线谱 PDF 字节（MuseScore 命令行无头排版）。

    找不到 MuseScore 时返回 None；排版失败抛 RuntimeError（错误信息面向用户，不暴露本机路径）。
    """
    musescore = find_musescore()
    if not musescore:
        return None
    with tempfile.TemporaryDirectory(prefix="pujian-score-") as temporary_dir:
        temporary_path = Path(temporary_dir)
        input_path = temporary_path / "score.musicxml"
        output_path = temporary_path / "score.pdf"
        input_path.write_text(musicxml, encoding="utf-8")
        env = dict(os.environ)
        # MuseScore 也会往系统临时目录写东西；指到本次任务目录，避免受限电脑上写 %TEMP% 失败。
        # 注意：subprocess 的 env 只接受字符串，Path 对象会报 "environment can only contain strings"。
        for name in ("TMP", "TEMP", "TMPDIR"):
            env[name] = str(temporary_path)
        try:
            process = subprocess.run(
                [musescore, "-o", str(output_path), str(input_path)],
                cwd=str(temporary_path),
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=MUSESCORE_TIMEOUT_SECONDS,
                check=False,
            )
        except subprocess.TimeoutExpired:
            raise RuntimeError("MuseScore 排版超时（超过 {} 秒），请稍后重试。".format(MUSESCORE_TIMEOUT_SECONDS))
        except OSError as error:
            print("[pujian] MuseScore 启动失败：{!r}".format(error))
            raise RuntimeError("MuseScore 启动失败，请检查安装是否完整。")
        if not output_path.is_file() or output_path.stat().st_size <= 0:
            detail = (process.stdout + process.stderr).decode("utf-8", errors="replace")[-600:].strip()
            if detail:
                # 详情只写到本地控制台：里面可能有本机路径/用户名，不回传给页面。
                print("[musescore] 排版失败，返回码 {}：\n{}".format(process.returncode, detail))
                print("[musescore] 详细日志见 %LOCALAPPDATA%\\MuseScore\\MuseScore4\\logs\\")
            raise RuntimeError("MuseScore 没能把这份乐谱排版成 PDF，请换一份乐谱重试。")
        pdf_bytes = output_path.read_bytes()
        if not pdf_bytes.startswith(b"%PDF-"):
            raise RuntimeError("MuseScore 输出的文件不是有效 PDF。")
        return pdf_bytes


def handle_score_to_pdf_request(handler):
    """POST /api/score/to-pdf：接收 MusicXML 文本（JSON `{"musicxml": "..."}` 或 raw XML），返回五线谱 PDF。

    MIDI 导入的「乐谱预览」和「导出五线谱 PDF」都走这里：同一份 MusicXML 只排版一次，
    页面直接用返回的 PDF 铺满预览区（和扫描 PDF 一样的分页浏览）。
    """
    content_type = handler.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
    if content_type not in ("application/json", "application/xml", "text/xml"):
        handler.send_json(415, {"error": "排版接口只接收 JSON 或 MusicXML 文本。"})
        return
    try:
        length = int(handler.headers.get("Content-Length", "0"))
    except ValueError:
        length = 0
    if length <= 0 or length > MAX_MUSICXML_BYTES:
        handler.send_json(413, {"error": "MusicXML 数据为空或超过上限。"})
        return
    try:
        raw = handler.rfile.read(length)
    except Exception:  # noqa: BLE001
        handler.send_json(400, {"error": "MusicXML 数据未完整接收，请重试。"})
        return
    if len(raw) != length:
        handler.send_json(400, {"error": "MusicXML 数据未完整接收，请重试。"})
        return
    if content_type == "application/json":
        try:
            payload = json.loads(raw.decode("utf-8"))
            musicxml = payload.get("musicxml") or ""
            title = str(payload.get("title") or "").strip()
        except (ValueError, UnicodeDecodeError, AttributeError):
            handler.send_json(400, {"error": "请求格式不正确。"})
            return
    else:
        musicxml = raw.decode("utf-8", errors="replace")
        title = ""
    if not isinstance(musicxml, str) or not musicxml.strip():
        handler.send_json(400, {"error": "没有收到可排版的 MusicXML。"})
        return
    if not musicxml.lstrip().startswith("<"):
        handler.send_json(400, {"error": "收到的内容不是 MusicXML。"})
        return
    if find_musescore() is None:
        handler.send_json(503, {
            "error": "本机没找到 MuseScore，暂时无法把乐谱排版成五线谱 PDF。安装 MuseScore 4 后即可预览；也可以先用「导出 MusicXML」在制谱软件里打开。",
            "reason": "engine-missing",
        })
        return
    if not MUSESCORE_SLOT.acquire(timeout=MUSESCORE_QUEUE_WAIT_SECONDS):
        handler.send_json(503, {"error": "本机排版任务正忙，请稍候重试。", "reason": "busy"})
        return
    try:
        pdf_bytes = render_musicxml_pdf(musicxml)
    except RuntimeError as error:
        handler.send_json(500, {"error": str(error)})
        return
    finally:
        MUSESCORE_SLOT.release()
    if not pdf_bytes:
        handler.send_json(503, {"error": "本机没找到 MuseScore，暂时无法排版五线谱 PDF。", "reason": "engine-missing"})
        return
    # HTTP 头只能是 latin-1：中文标题放进 RFC 5987 的 filename*，filename= 用 ASCII 兜底。
    filename = "score.pdf"
    disposition = 'inline; filename="score.pdf"'
    if title:
        ascii_title = "".join(char for char in title if char.isascii() and (char.isalnum() or char in " -_"))[:60].strip()
        if ascii_title:
            filename = ascii_title + ".pdf"
            disposition = 'inline; filename="{}"'.format(filename)
        if not title.isascii():
            disposition += "; filename*=UTF-8''" + quote(title[:60] + ".pdf")
    handler.send_response(200)
    handler.send_header("Content-Type", "application/pdf")
    handler.send_header("Content-Length", str(len(pdf_bytes)))
    handler.send_header("Content-Disposition", disposition)
    handler.send_header("Cache-Control", "no-store")
    handler.end_headers()
    handler.wfile.write(pdf_bytes)


def handle_tempo_text_request(handler):
    """POST /api/omr/tempo-text：接收 PDF 字节，返回文字层里的速度标记。"""
    try:
        length = int(handler.headers.get("Content-Length", "0"))
    except ValueError:
        length = 0
    if length <= 0 or length > MAX_MUSICXML_BYTES:
        handler.send_json(413, {"error": "PDF 数据为空或超过上限。"})
        return
    try:
        payload = handler.rfile.read(length)
    except Exception:  # noqa: BLE001
        handler.send_json(400, {"error": "PDF 数据未完整接收。"})
        return
    if not payload.startswith(b"%PDF-"):
        handler.send_json(400, {"error": "这不是 PDF 文件。"})
        return
    marks = read_tempo_marks_from_pdf(payload)
    handler.send_json(200, {"marks": marks})


def read_tempo_marks(image_bytes_list):
    """用谱面图读速度标记（♩=138 这类），返回每页的候选列表。

    与 Audiveris 的差别：它把速度记号当音乐符号 + 文字一起识别，
    实测《在山魔王的宫殿》第 1 页 5 处标记只输出 1 处、还读成 66。
    这里把「=」和数字当作普通图形/文字来认（见 tools/ocr_tempo.py），
    实测同一页 5 处全部读对（138/80/85/90/95）。

    返回 [{page, tempos: [{x, y, bpm}]}]；任何异常都返回空候选，不影响主流程。
    """
    try:
        sys.path.insert(0, str(PROJECT_DIR / "tools"))
        import ocr_tempo  # noqa: F401  （延迟导入：没装 numpy 时主流程不受影响）
        from PIL import Image
    except Exception as error:  # noqa: BLE001
        print("[pujian] 速度 OCR 不可用：{!r}".format(error))
        return []

    pages = []
    for index, image_bytes in enumerate(image_bytes_list, start=1):
        try:
            image = Image.open(io.BytesIO(image_bytes))
            import numpy as np
            gray = np.asarray(image.convert("L"), dtype=np.uint8)
            tempos = ocr_tempo.tempos_in_page(gray)
        except Exception as error:  # noqa: BLE001
            print("[pujian] 第 {} 页速度 OCR 失败：{!r}".format(index, error))
            tempos = []
        pages.append({"page": index, "tempos": tempos})
    return pages


def handle_tempo_request(handler):
    """POST /api/omr/tempo 的处理：接收一组页面图（base64），返回速度候选。"""
    try:
        length = int(handler.headers.get("Content-Length", "0"))
    except ValueError:
        length = 0
    if length <= 0 or length > MAX_BATCH_BYTES:
        handler.send_json(413, {"error": "图片数据为空或超过上限。"})
        return
    try:
        payload = json.loads(handler.rfile.read(length).decode("utf-8"))
        images = payload.get("images") or []
        raw = [base64.b64decode(item) for item in images]
    except Exception:  # noqa: BLE001
        handler.send_json(400, {"error": "请求格式不正确。"})
        return
    if not raw:
        handler.send_json(400, {"error": "没有收到图片。"})
        return
    handler.send_json(200, {"pages": read_tempo_marks(raw[:MAX_BATCH_PAGES])})


# 一次只跑一个 OMR 任务；并发请求直接拒绝，避免线程与内存被拖垮。
OMR_SLOT = threading.Lock()
OMR_QUEUE_WAIT_SECONDS = 30
REQUEST_TIMEOUT_SECONDS = 30

SECURITY_HEADERS = (
    ("X-Content-Type-Options", "nosniff"),
    ("X-Frame-Options", "DENY"),
    ("Referrer-Policy", "no-referrer"),
    ("Content-Security-Policy", (
        "default-src 'self'; "
        # 'wasm-unsafe-eval' 只允许 WebAssembly 编译/实例化（MP3 编码器用 wasm 版 LAME，
        # 比纯 JS 的 lamejs 快一个数量级）；它不等于放开 eval，JS 动态执行仍然被禁止。
        "script-src 'self' 'wasm-unsafe-eval'; "
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
        "font-src 'self' data: https://fonts.gstatic.com; "
        "img-src 'self' blob: data:; "
        "media-src 'self' blob:; "
        "connect-src 'self'; "
        "worker-src 'self' blob:; "
        "object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
    )),
)


def find_homr():
    configured = os.environ.get("HOMR_EXECUTABLE", "").strip()
    if configured:
        configured_path = Path(configured).expanduser()
        if configured_path.is_file():
            return str(configured_path.resolve())
        resolved = shutil.which(configured)
        if resolved:
            return resolved
    local_candidates = (
        PROJECT_DIR / ".venv" / "Scripts" / "homr.exe",
        PROJECT_DIR / ".venv" / "Scripts" / "homr",
        PROJECT_DIR / ".venv" / "bin" / "homr",
    )
    for candidate in local_candidates:
        if candidate.is_file():
            return str(candidate)
    return shutil.which("homr")


def find_audiveris():
    """Audiveris 是 Java 程序，优先用项目自带的可移植版本（.tools/audiveris），其次找 PATH。"""
    configured = os.environ.get("AUDIVERIS_EXECUTABLE", "").strip()
    if configured:
        configured_path = Path(configured).expanduser()
        if configured_path.is_file():
            return str(configured_path.resolve())
        resolved = shutil.which(configured)
        if resolved:
            return resolved
    local_candidates = (
        PROJECT_DIR / ".tools" / "audiveris" / "Audiveris" / "Audiveris.exe",
        PROJECT_DIR / ".tools" / "audiveris" / "Audiveris" / "bin" / "Audiveris",
    )
    for candidate in local_candidates:
        if candidate.is_file():
            return str(candidate)
    return shutil.which("Audiveris")


OCR_TESSDATA_DIR = PROJECT_DIR / ".tools" / "audiveris" / "tessdata"


def audiveris_ocr_languages():
    """Audiveris 的 OCR 语言包（*.traineddata）装了哪些。

    为什么要 OCR：Audiveris 的 TEXTS 步骤用 Tesseract 读谱面文字；
    **谱面左上角的「♩ = 66」这类速度标记也是文字**，没有 OCR 就读不出来，
    识别结果只能退回默认 84 BPM（用户反馈「演奏怎么这么快」的根因）。装了 eng 语言包后，
    Audiveris 会把速度标记还原成 MusicXML 的 <metronome>/<sound tempo>，我们就能自动填 BPM。
    """
    if not OCR_TESSDATA_DIR.is_dir():
        return []
    return sorted(item.stem for item in OCR_TESSDATA_DIR.glob("*.traineddata") if item.stat().st_size > 100000)


def find_jianpu_python():
    """简谱识别（jianpu.py）需要 opencv-python 与 Pillow，它们随 homr 装在项目 .venv 里。

    找不到 .venv 时退回当前解释器：那样 jianpu.py 会自报依赖缺失，
    接口据此返回「引擎不可用」，让前端优雅降级，而不是抛栈。
    """
    configured = os.environ.get("JIANPU_PYTHON", "").strip()
    if configured:
        configured_path = Path(configured).expanduser()
        if configured_path.is_file():
            return str(configured_path.resolve())
        resolved = shutil.which(configured)
        if resolved:
            return resolved
    for candidate in (
        PROJECT_DIR / ".venv" / "Scripts" / "python.exe",
        PROJECT_DIR / ".venv" / "bin" / "python",
    ):
        if candidate.is_file():
            return str(candidate)
    return sys.executable


def available_memory_gb():
    """本机当前可用物理内存（GB）；拿不到就返回 None（调用方退回按核数估算）。

    为什么不用 psutil：serve.py 一直坚持标准库（用户不装依赖也能跑）。
    Windows 用 ctypes 调 kernel32.GlobalMemoryStatusEx 取 ullAvailPhys；
    POSIX 用 os.sysconf 读 SC_AVPHYS_PAGES；都失败就返回 None，
    让 omr_worker_count 退回「按核数」公式——多开进程只是变慢，不会影响正确性。
    """
    try:
        if os.name == "nt":
            import ctypes

            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            status = MEMORYSTATUSEX()
            status.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                return status.ullAvailPhys / (1024.0 ** 3)
            return None
        pages = os.sysconf("SC_AVPHYS_PAGES")
        page_size = os.sysconf("SC_PAGE_SIZE")
        if pages > 0 and page_size > 0:
            return pages * page_size / (1024.0 ** 3)
    except Exception:  # noqa: BLE001  平台不支持就退回按核数
        return None
    return None


def omr_worker_count(page_count):
    """整本识别要开几个 Audiveris 进程。

    为什么要并行：Audiveris 单个 JVM 内部的并行度有限（实测 16 核机器上单进程
    平均只吃约 1.5–1.8 个核），整本页面多时 CPU 用不满。同一个 JVM 里的多页是
    **顺序**处理的，所以只能靠多进程把页分散开。

    实测（16 核 / 32G，8 页 150 DPI 图片型 PDF，每页 OMR 图 2970×4200）：
        1 进程 171.5 秒（21.4 秒/页）；
        2 进程 95.2 秒；3 进程 73.7 秒；4 进程 55.2 秒；
        **8 进程 42.4 秒**（1 页/进程，最快，识别结果音符数与单进程完全一致）。
    注意瓶颈是「每个分片的最长页数 × 单页耗时」：4 进程时 2 页/分片要 55 秒，
    所以页数≤上限时按「一页一进程」最划算；页数远多于进程数时才靠交错分片均衡。

    取值：`min(8, 核数//2, 可用内存GB//1.3, 页数)`，下限 1。
    - 16 核 → 8 个；8 核 → 4 个；4 核 → 2 个；
    - 内存按每个 Audiveris 进程约 1.3 GB 估算：本机 8 进程实测峰值——单进程 0.97 GB、
      8 进程合计 6.1 GB（平均 0.76 GB/进程）。所以 1.3 GB/进程已含约 35% 余量；
      若按 2.5 GB 估，12 GB 可用内存的机器会被压到 4 进程、丢掉「一页一进程」的最优档位
      （8 页实测 8 进程 42.4 秒 vs 4 进程 55.2 秒）。小内存机器会自动少开，避免进交换区；
    - 页数 2 也开 2 个进程：单页要 27–35 秒，而多开一个 JVM 只要约 3 秒，并行是净赚。
    可用环境变量 PUJIAN_OMR_WORKERS 覆盖（1–8），显式指定时不再做内存/核数判断。
    """
    if page_count <= 1:
        return 1
    try:
        desired = int(os.environ.get("PUJIAN_OMR_WORKERS", "0"))
    except ValueError:
        desired = 0
    if desired > 0:
        return min(8, max(1, desired), page_count)
    cores = os.cpu_count() or 4
    by_cpu = max(1, cores // 2)
    memory_gb = available_memory_gb()
    if memory_gb is None:
        by_memory = 8          # 读不到内存信息：只按核数限制，不影响正确性
    else:
        by_memory = max(1, int(memory_gb // 1.3))
    return max(1, min(8, by_cpu, by_memory, page_count))


def omr_child_env(temporary_path):
    """给识谱子进程准备环境变量，把临时目录指到本次任务自己的目录。

    为什么要这么做：Audiveris 是 Java 程序，JVM 默认把临时文件写到系统 %TEMP%
    （`java.io.tmpdir`）。在机房/学校这类受限电脑上，%TEMP% 常常不允许子进程新建文件，
    于是 JVM 解压音符分类模型失败，整页识别会以
    `Error in reaching step PAGE` 告终（真实原因藏在 stderr 里：
    `AccessDeniedException: %TEMP%\\AbstractClassifier-*.tmp`）。
    把 TMP/TEMP/TMPDIR 指到本次请求自己的临时目录后即可正常工作。
    顺带一个好处：多个识谱任务之间不会抢同一个临时文件。
    """
    env = dict(os.environ)
    job_temp = str(temporary_path)
    for name in ("TMP", "TEMP", "TMPDIR"):
        env[name] = job_temp
    # 装了声学文字识别（OCR）语言包就指给它，Audiveris 才能读出谱面上的速度标记/歌词。
    if audiveris_ocr_languages():
        env["TESSDATA_PREFIX"] = str(OCR_TESSDATA_DIR)
    return env


JIANPU_SCRIPT = PROJECT_DIR / "jianpu.py"


def jianpu_available():
    """简谱识别是否可用：需要 jianpu.py，以及一个带 opencv 的解释器。

    带 opencv 的解释器通常就是装了 homr 的项目 .venv；也可用 JIANPU_PYTHON 指定。
    serve.py 自身用什么解释器启动都不影响这里（避免用 .venv 启动时误报不可用）。
    """
    if not JIANPU_SCRIPT.is_file():
        return False
    if os.environ.get("JIANPU_PYTHON", "").strip():
        return True
    return any(candidate.is_file() for candidate in (
        PROJECT_DIR / ".venv" / "Scripts" / "python.exe",
        PROJECT_DIR / ".venv" / "bin" / "python",
    ))


def cleanup_audio_jobs(now=None):
    """清理过期任务：产物只保留 6 小时（用户可能边听边改谱），过期删目录、删记录。"""
    now = time.time() if now is None else now
    expired = []
    with AUDIO_JOB_LOCK:
        for job_id, job in list(AUDIO_JOBS.items()):
            finished = job.get("finishedAt")
            if (job.get("state") in ("ready", "failed", "cancelled")
                    and finished and now - finished > AUDIO_JOB_TTL_SECONDS):
                expired.append(job)
    for job in expired:
        with AUDIO_JOB_LOCK:
            AUDIO_JOBS.pop(job["id"], None)
        shutil.rmtree(job["dir"], ignore_errors=True)
    return len(expired)


def audio_job_payload(job):
    """任务对象 → HTTP 响应体（不包含本机绝对路径）。"""
    payload = {
        "jobId": job["id"],
        "state": job["state"],
        "stage": job.get("stage") or "",
        "progress": job.get("progress"),
        "message": job.get("message") or "",
        "error": job.get("error"),
        "createdAt": job.get("createdAt"),
        "startedAt": job.get("startedAt"),
        "finishedAt": job.get("finishedAt"),
        "title": job.get("title") or "",
        "model": job.get("model") or "small",
        "partial": bool(job.get("partial")),
        "seconds": (job.get("options") or {}).get("seconds", 0),
    }
    if job["state"] == "running":
        elapsed = max(0, int(time.time() - (job.get("startedAt") or job.get("createdAt") or time.time())))
        stage_text = {
            "preparing": "正在准备音频",
            "transcribing": "正在转写",
            "calibrating": "正在校准时间轴与速度",
            "finalizing": "正在收尾",
        }.get(job.get("stage"), "正在转写")
        payload["message"] = "{}（已用 {} 分 {} 秒）".format(stage_text, elapsed // 60, elapsed % 60)
        payload["elapsed"] = elapsed
    report = job.get("report") or {}
    if report:
        outputs = report.get("outputs") or {}
        payload["model"] = report.get("model") or payload["model"]
        payload["engine"] = report.get("engine") or ""
        payload["noteCount"] = int(outputs.get("noteCount") or 0)
        payload["trackCount"] = len(outputs.get("tracks") or [])
        payload["calibration"] = report.get("calibration") or {}
        payload["report"] = {
            "warnings": report.get("warnings") or [],
            "timing": report.get("timing") or {},
            "input": report.get("input") or {},
        }
    return payload


def run_audio_job(job_id):
    """后台任务：跑一次转写并维护任务状态。异常一律落到任务对象里，不向外抛。"""
    with AUDIO_JOB_LOCK:
        job = AUDIO_JOBS.get(job_id)
    if not job:
        return
    log_path = job["dir"] / "job.log"
    started = time.time()
    with AUDIO_JOB_LOCK:
        job.update({"state": "running", "stage": "preparing", "startedAt": started,
                    "message": "正在准备音频…"})

    def log(message):
        line = "[{}] {}".format(time.strftime("%H:%M:%S"), str(message).rstrip())
        lines = job.setdefault("logLines", [])
        lines.append(line)
        if len(lines) > 400:
            del lines[:200]
        try:
            with log_path.open("a", encoding="utf-8") as stream:
                stream.write(line + "\n")
        except OSError:
            pass

    def progress(value):
        with AUDIO_JOB_LOCK:
            try:
                job["progress"] = round(max(0.0, min(1.0, float(value))), 3)
            except (TypeError, ValueError):
                return
            job["stage"] = "transcribing"

    def on_stage(stage):
        with AUDIO_JOB_LOCK:
            job["stage"] = stage
            job["message"] = {
                "calibrating": "正在校准时间轴与速度…",
                "finalizing": "正在收尾…",
            }.get(stage, job.get("message") or "")

    try:
        options = dict(job.get("options") or {})
        options["title"] = job.get("title") or ""
        options["should_cancel"] = lambda: bool(job.get("cancelRequested"))
        options["on_stage"] = on_stage
        report = audio_score.transcribe(job["dir"], job["dir"] / job["inputName"],
                                        options, log, progress)
        with AUDIO_JOB_LOCK:
            job.update({
                "state": "ready", "stage": "done", "progress": 1.0,
                "message": "转写完成", "report": report, "finishedAt": time.time(),
                "artifacts": sorted(AUDIO_ARTIFACTS.keys()),
            })
    except audio_score.AudioCancelled:
        log("用户取消了这次转写。")
        with AUDIO_JOB_LOCK:
            job.update({"state": "cancelled", "stage": "done", "message": "已取消",
                        "finishedAt": time.time()})
    except audio_score.AudioEngineError as error:
        log("[{}] {}".format(error.code, error.detail or error.user_message))
        with AUDIO_JOB_LOCK:
            job.update({
                "state": "failed", "stage": "done", "message": error.user_message,
                "error": {"code": error.code, "message": error.user_message},
                "finishedAt": time.time(),
            })
    except Exception as error:  # noqa: BLE001 - 后台线程不能把异常抛给服务器
        log("未知错误：{!r}".format(error))
        log(traceback.format_exc()[-1200:])
        with AUDIO_JOB_LOCK:
            job.update({
                "state": "failed", "stage": "done",
                "message": "听歌制谱遇到未知错误，详情见任务日志。",
                "error": {"code": "engine-failed", "message": "听歌制谱遇到未知错误，详情见任务日志。"},
                "finishedAt": time.time(),
            })


def submit_audio_job(job_id):
    """后台跑转写：daemon 线程，服务退出时不阻塞。"""
    thread = threading.Thread(target=run_audio_job, args=(job_id,),
                              name="pujian-audio-{}".format(job_id), daemon=True)
    thread.start()


def sanitize_audio_filename(raw):
    """文件名清洗：去掉路径、控制字符、超长部分，防止逃逸任务目录。"""
    name = unquote(str(raw or "")).strip().replace("\\", "/")
    name = Path(name).name
    name = re.sub(r"[\x00-\x1f\x7f]", "", name).strip()
    return name[:120] or "audio"


def parse_audio_options(raw):
    """解析 X-Audio-Options；非法 JSON 抛 ValueError（由调用方回 400）。"""
    payload = json.loads(raw) if raw else {}
    if not isinstance(payload, dict):
        raise ValueError("选项必须是 JSON 对象")
    model = str(payload.get("model") or "small").lower()
    if model not in audio_score.MODEL_CHOICES:
        model = audio_score.DEFAULT_MODEL
    try:
        seconds = float(payload.get("seconds") or 0)
    except (TypeError, ValueError):
        seconds = 0
    # 预览只允许 15–600 秒；其它值按「整首」处理，避免用户填出奇怪的范围。
    if seconds and not (15 <= seconds <= 600):
        seconds = 0
    instruments = payload.get("instruments") or []
    if not isinstance(instruments, list):
        instruments = []
    return {
        "model": model,
        "seconds": seconds,
        "instruments": [str(item)[:30] for item in instruments[:12]],
    }


def handle_audio_status_request(handler):
    """GET /api/audio/status：引擎/ffmpeg/MuseScore 是否就绪。"""
    cleanup_audio_jobs()
    status = audio_score.probe_engine()
    status["musescoreAvailable"] = find_musescore() is not None
    status["ffmpegAvailable"] = bool(audio_score.find_ffmpeg())
    handler.send_json(200, status)


def handle_audio_transcribe_request(handler):
    """POST /api/audio/transcribe：收原始音频字节，建任务，交给单线程池。"""
    content_type = handler.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
    if content_type not in ("application/octet-stream",) and not content_type.startswith("audio/"):
        handler.close_connection = True
        handler.send_json(415, {"error": "听歌制谱只接收音频文件（MP3/WAV/M4A/FLAC 等）。",
                                "code": "audio-format"})
        return
    try:
        length = int(handler.headers.get("Content-Length", "0"))
    except ValueError:
        length = 0
    if length <= 0:
        handler.close_connection = True
        handler.send_json(400, {"error": "音频数据为空。", "code": "audio-format"})
        return
    if length > MAX_AUDIO_BYTES:
        handler.close_connection = True
        handler.send_json(413, {"error": "音频超过 120 MB，请先裁剪成更短的片段。",
                                "code": "audio-too-large"})
        return
    filename = sanitize_audio_filename(handler.headers.get("X-Audio-Filename", ""))
    suffix = Path(filename).suffix.lower()
    if suffix not in audio_score.AUDIO_SUFFIXES:
        handler.close_connection = True
        handler.send_json(400, {
            "error": "这个文件看起来不是音频（支持 MP3/WAV/M4A/FLAC/OGG/AAC 等）。",
            "code": "audio-format",
        })
        return
    try:
        options = parse_audio_options(handler.headers.get("X-Audio-Options", ""))
    except (ValueError, TypeError):
        handler.close_connection = True
        handler.send_json(400, {"error": "音频选项格式不正确。", "code": "audio-format"})
        return

    status = audio_score.probe_engine()
    if not status.get("available"):
        handler.close_connection = True
        handler.send_json(503, {
            "error": status.get("reason") or "听歌制谱引擎还没安装好。",
            "code": "engine-missing",
            "reason": "engine-missing",
        })
        return

    cleanup_audio_jobs()
    with AUDIO_JOB_LOCK:
        busy = any(job.get("state") in ("queued", "running") for job in AUDIO_JOBS.values())
    if busy:
        handler.close_connection = True
        handler.send_json(503, {"error": "已有音频正在转写，请等它完成或先取消。",
                                "code": "busy", "reason": "busy"})
        return

    try:
        audio_bytes = handler.rfile.read(length)
    except Exception:  # noqa: BLE001
        handler.send_json(400, {"error": "音频数据未完整接收，请重试。", "code": "audio-format"})
        return
    if len(audio_bytes) != length or length < 16:
        handler.send_json(400, {"error": "音频数据未完整接收，请重试。", "code": "audio-format"})
        return

    job_id = os.urandom(8).hex()
    job_dir = AUDIO_JOB_ROOT / job_id
    try:
        job_dir.mkdir(parents=True, exist_ok=True)
        input_name = "input" + suffix
        (job_dir / input_name).write_bytes(audio_bytes)
    except OSError as error:
        print("[audio] 无法创建任务目录：{!r}".format(error))
        handler.send_json(500, {"error": "本机无法创建音频任务目录，请检查磁盘空间。",
                                "code": "engine-failed"})
        return

    job = {
        "id": job_id,
        "dir": job_dir,
        "inputName": input_name,
        "state": "queued",
        "stage": "preparing",
        "progress": None,
        "message": "排队中…",
        "error": None,
        "createdAt": time.time(),
        "startedAt": None,
        "finishedAt": None,
        "options": options,
        "title": Path(filename).stem or "听歌制谱",
        "model": options["model"],
        "partial": bool(options["seconds"]),
        "cancelRequested": False,
        "report": None,
        "logLines": [],
    }
    with AUDIO_JOB_LOCK:
        AUDIO_JOBS[job_id] = job
    submit_audio_job(job_id)
    handler.send_json(202, {"jobId": job_id, "state": "queued"})


def handle_audio_job_get(handler, route):
    """GET /api/audio/jobs/<id> 或 /api/audio/jobs/<id>/artifacts/<name>。"""
    prefix = "/api/audio/jobs/"
    rest = unquote(route[len(prefix):])
    parts = [part for part in rest.split("/") if part]
    cleanup_audio_jobs()
    if len(parts) == 1:
        with AUDIO_JOB_LOCK:
            job = AUDIO_JOBS.get(parts[0])
        if not job:
            handler.send_json(404, {"error": "任务不存在或已过期。", "code": "not-found"})
            return
        handler.send_json(200, audio_job_payload(job))
        return
    if len(parts) == 3 and parts[1] == "artifacts":
        job_id, name = parts[0], parts[2]
        if name not in AUDIO_ARTIFACTS:
            handler.send_json(404, {"error": "没有这个产物。"})
            return
        with AUDIO_JOB_LOCK:
            job = AUDIO_JOBS.get(job_id)
        if not job:
            handler.send_json(404, {"error": "任务不存在或已过期。"})
            return
        base = job["dir"].resolve()
        path = (base / name).resolve()
        # 双重保险：白名单 + resolve 后仍在任务目录内（防 ../ 穿越）。
        if not path.is_relative_to(base) or not path.is_file():
            handler.send_json(404, {"error": "产物还没生成。"})
            return
        try:
            data = path.read_bytes()
        except OSError:
            handler.send_json(500, {"error": "产物读取失败，请重试。"})
            return
        handler.send_response(200)
        handler.send_header("Content-Type", AUDIO_ARTIFACTS[name])
        handler.send_header("Content-Length", str(len(data)))
        handler.send_header("Content-Disposition", 'inline; filename="{}"'.format(name))
        handler.send_header("Cache-Control", "no-store")
        handler.end_headers()
        handler.wfile.write(data)
        return
    handler.send_error(404)


def handle_audio_job_delete(handler, route):
    """DELETE /api/audio/jobs/<id>：运行中的任务标记取消，已完成的任务立刻删目录。"""
    prefix = "/api/audio/jobs/"
    rest = unquote(route[len(prefix):])
    parts = [part for part in rest.split("/") if part]
    if len(parts) != 1:
        handler.send_error(404)
        return
    with AUDIO_JOB_LOCK:
        job = AUDIO_JOBS.get(parts[0])
        if job and job.get("state") in ("queued", "running"):
            job["cancelRequested"] = True
            handler.send_json(200, {"ok": True, "state": "cancelling"})
            return
        if job:
            AUDIO_JOBS.pop(parts[0], None)
    if not job:
        handler.send_json(404, {"error": "任务不存在或已过期。"})
        return
    shutil.rmtree(job["dir"], ignore_errors=True)
    handler.send_json(200, {"ok": True, "state": "cancelled"})


class ProjectHandler(SimpleHTTPRequestHandler):
    # HTTP/1.1 + keep-alive：浏览器复用连接，音源几百个请求不用逐个新建 TCP（实测明显更快）。
    protocol_version = "HTTP/1.1"
    # 给每个连接设置读超时，避免客户端声明 Content-Length 后慢速滴流、长期占用线程。
    timeout = REQUEST_TIMEOUT_SECONDS

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(PROJECT_DIR), **kwargs)

    # 这些是要跟着代码一起更新的文件：每次都必须向服务器确认（304 也很快），
    # 绝对不能沿用浏览器启发式缓存——否则用户刷新后还在跑旧版 app.js。
    NO_CACHE_SUFFIXES = (".html", ".js", ".mjs", ".css", ".json")

    def end_headers(self):
        for name, value in SECURITY_HEADERS:
            self.send_header(name, value)
        path = urlsplit(self.path).path
        if path.startswith("/.assets/"):
            # 采样音源（几千个 mp3/ogg/wav，共约 220 MB）几乎不变：
            # 让浏览器长期缓存，第二次打开页面就不用重新下载（只花解码时间）。
            self.send_header("Cache-Control", "public, max-age=31536000, immutable")
        elif path in ("", "/") or path.endswith(self.NO_CACHE_SUFFIXES):
            self.send_header("Cache-Control", "no-cache, must-revalidate")
        super().end_headers()

    def send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def host_is_allowed(self):
        host = self.headers.get("Host", "").strip()
        if not host:
            return False
        if host.startswith("["):
            hostname = host[1:host.find("]")] if "]" in host else host
        else:
            hostname = host.split(":", 1)[0]
        return hostname.lower() in ALLOWED_HOSTS

    def path_is_servable(self):
        """只服务项目根目录下的白名单静态文件，以及 vendor/ 下的本地依赖；
        拒绝隐藏文件、其他子目录与代码/依赖文件。"""
        decoded = unquote(urlsplit(self.path).path)
        if "\x00" in decoded:
            return False
        if decoded in ("", "/"):
            return True
        parts = [part for part in decoded.replace("\\", "/").split("/") if part not in ("", ".")]
        if not parts:
            return False
        # 隐藏文件一律拒绝，但 .assets 例外：它是「真实音色」采样音源的存放目录（只放 mp3/wav/json，
        # 由安装器下载，不进 git）。wav 是 SSO 男女声合唱样本：SFZ 只提供 wav，安装器转成 24 kHz 单声道后直接回放。
        if any((part.startswith(".") and part != ".assets") or part.lower() in DENIED_SEGMENTS
               for part in parts):
            return False
        # 顶层单文件：按后缀白名单放行；其他子目录一律拒绝。
        if len(parts) == 1:
            return Path(parts[0]).suffix.lower() in ALLOWED_SUFFIXES
        # vendor/ 下的本地依赖（如 pdf.js）与 .assets/ 下的采样音源允许深层访问，仍受后缀白名单约束。
        return parts[0] in ("vendor", ".assets") and Path(parts[-1]).suffix.lower() in ALLOWED_SUFFIXES

    def do_GET(self):
        if self.path.split("?", 1)[0] == "/api/omr/status":
            self.send_json(200, {
                "homrAvailable": find_homr() is not None,
                "audiverisAvailable": find_audiveris() is not None,
                "audiverisOcr": audiveris_ocr_languages(),
                "jianpuAvailable": jianpu_available(),
                # MuseScore 只用于「把 MusicXML 排版成五线谱 PDF」（MIDI 导入预览/导出）；
                # 没有它时导入 MIDI 仍可用，只是预览区降级提示。
                "musescoreAvailable": find_musescore() is not None,
            })
            return
        if self.path.split("?", 1)[0] == "/api/version":
            # 页面代码版本：app.js 里的 APP_BUILD。浏览器会拿它和自己那份比对，
            # 不一致就提示「按 Ctrl+F5 刷新」——避免用户拿着旧缓存页面判断「怎么还是不准」。
            self.send_json(200, {"build": read_app_build()})
            return
        route = self.path.split("?", 1)[0]
        if route == "/api/audio/status" or route.startswith("/api/audio/jobs/"):
            # 音频任务含用户上传的内容与产物路径：GET 也要求 Host 必须是本机。
            if not self.host_is_allowed():
                self.send_error(403, "Forbidden")
                return
            if route == "/api/audio/status":
                handle_audio_status_request(self)
            else:
                handle_audio_job_get(self, route)
            return
        if not self.path_is_servable():
            self.send_error(404, "Not Found")
            return
        super().do_GET()

    def do_HEAD(self):
        if not self.host_is_allowed():
            self.send_error(403, "Forbidden")
            return
        if not self.path_is_servable():
            self.send_error(404, "Not Found")
            return
        super().do_HEAD()

    def do_DELETE(self):
        if not self.host_is_allowed():
            self.send_error(403, "Forbidden")
            return
        route = self.path.split("?", 1)[0]
        if route.startswith("/api/audio/jobs/"):
            handle_audio_job_delete(self, route)
            return
        self.send_error(404)

    def list_directory(self, path):
        # 关闭目录列表：目录请求一律 404，不暴露项目结构。
        self.send_error(404, "Not Found")
        return None

    def read_image_body(self):
        """校验并读取 POST 上来的图片，返回 (图片字节, 后缀)。

        只收 PNG/JPEG、限制 25 MB、校验魔数。校验失败时本方法已自行发送响应并返回 None。
        """
        content_type = self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
        image_types = {
            "image/png": (b"\x89PNG\r\n\x1a\n", ".png"),
            "image/jpeg": (b"\xff\xd8\xff", ".jpg"),
        }
        if content_type not in image_types:
            self.send_json(415, {"error": "本机识谱接口只接收 PNG 或 JPEG 图片。"})
            return None
        try:
            content_length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            content_length = 0
        if content_length <= 0 or content_length > MAX_IMAGE_BYTES:
            self.send_json(413, {"error": "当前页面图片为空或超过 25 MB。"})
            return None
        signature, suffix = image_types[content_type]
        image_bytes = self.rfile.read(content_length)
        if len(image_bytes) != content_length:
            self.send_json(400, {"error": "图片数据未完整接收，请重试。"})
            return None
        if not image_bytes.startswith(signature):
            self.send_json(400, {"error": "图片内容与文件格式不匹配。"})
            return None
        return image_bytes, suffix

    def do_POST(self):
        if not self.host_is_allowed():
            self.send_error(403, "Forbidden")
            return
        route = self.path.split("?", 1)[0]
        if route == "/api/omr/tempo":
            handle_tempo_request(self)
            return
        if route == "/api/omr/tempo-text":
            handle_tempo_text_request(self)
            return
        if route == "/api/omr/pdf-layout":
            handle_pdf_layout_request(self)
            return
        if route == "/api/score/to-pdf":
            handle_score_to_pdf_request(self)
            return
        if route == "/api/audio/transcribe":
            handle_audio_transcribe_request(self)
            return
        if route == "/api/jianpu/recognize":
            self.handle_jianpu()
            return
        if route == "/api/perf":
            self.handle_perf_report()
            return
        if route == "/api/omr/recognize-batch":
            self.handle_audiveris_batch()
            return
        if route == "/api/jianpu/recognize-batch":
            self.handle_jianpu_batch()
            return
        if route != "/api/omr/recognize":
            self.send_error(404)
            return

        # engine 参数：audiveris=整页识别（多声部）；homr=单谱表裁片（逐行识别用）。
        # 不传时默认 homr，保持逐行识别流程的既有语义。
        engine = (parse_qs(urlsplit(self.path).query).get("engine", ["homr"])[0] or "homr").lower()
        if engine not in ("audiveris", "homr"):
            self.send_json(400, {"error": "不支持的识谱引擎参数。"})
            return

        body = self.read_image_body()
        if body is None:
            return
        image_bytes, suffix = body

        # 并发闸门：同一时刻只跑一个 OMR 任务。这里短暂等待而不是立刻拒绝，
        # 避免客户端两次请求之间几毫秒的抖动被误判成"任务繁忙"而放弃整页专业识别。
        if not OMR_SLOT.acquire(timeout=OMR_QUEUE_WAIT_SECONDS):
            self.send_json(503, {"error": "本机识谱任务正忙，请稍候重试。", "reason": "busy"})
            return
        try:
            with tempfile.TemporaryDirectory(prefix="pujian-omr-") as temporary_dir:
                temporary_path = Path(temporary_dir)
                input_path = temporary_path / ("score" + suffix)
                input_path.write_bytes(image_bytes)
                if engine == "audiveris":
                    self.run_audiveris(input_path, temporary_path)
                else:
                    self.run_homr(input_path, temporary_path)
        except subprocess.TimeoutExpired:
            self.send_json(504, {"error": "本机识谱超过 5 分钟，已停止处理。"})
        except FileNotFoundError:
            self.send_json(503, {"error": "找不到本机识谱引擎，请检查 AUDIVERIS_EXECUTABLE / HOMR_EXECUTABLE 设置。"})
        except Exception as error:
            print("[pujian] 识谱接口出错：{!r}".format(error))
            self.send_json(500, {"error": "本机识谱接口出错，详情见启动窗口。"})
        finally:
            OMR_SLOT.release()

    def run_audiveris(self, input_path, temporary_path):
        """整页交给 Audiveris 识别，输出多声部 MusicXML。"""
        audiveris = find_audiveris()
        if not audiveris:
            self.send_json(503, {"error": "未找到本机 Audiveris。", "reason": "engine-missing"})
            return
        output_dir = temporary_path / "audiveris-out"
        output_dir.mkdir()
        process = subprocess.run(
            [audiveris, "-batch", "-transcribe", "-export", "-output", str(output_dir), "--", str(input_path)],
            cwd=str(temporary_path),
            env=omr_child_env(temporary_path),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=300,
            check=False,
        )
        mxl_files = sorted(path for path in output_dir.rglob("*.mxl") if path.is_file())
        if not mxl_files:
            detail = (process.stderr.decode("utf-8", errors="replace") + process.stdout.decode("utf-8", errors="replace"))[-1200:].strip()
            if detail:
                # 详情只写到本地控制台，不回传给页面，避免泄露本机路径与用户名。
                print("[audiveris] 识谱失败，返回码 {}：\n{}".format(process.returncode, detail))
            if "Sheet ignored" in detail or "Error in reaching step" in detail:
                message = "Audiveris 没能从这张图里读出谱线（可能是分辨率太低或画面不完整）。可换更清晰的整页图片，或改用逐行识别。"
            elif process.returncode != 0:
                message = "本机 Audiveris 执行失败（返回码 {}），详情见启动窗口。".format(process.returncode)
            else:
                message = "本机 Audiveris 没有生成 MusicXML 结果。"
            self.send_json(422, {"error": message, "engine": "audiveris"})
            return
        mxl_path = mxl_files[0]
        if mxl_path.stat().st_size > MAX_MUSICXML_BYTES:
            self.send_json(413, {"error": "本机识谱输出的 MusicXML 超过 50 MB。"})
            return
        result = read_musicxml_from_mxl(mxl_path)
        if isinstance(result, tuple):
            message, payload = result
            self.send_json(message, payload)
            return
        self.send_json(200, {"musicxml": result, "engine": "audiveris"})

    def read_batch_images(self, temporary_path):
        """读取「整本识别」请求里的 base64 图片，落盘成 page001.png / page002.png …

        请求体：JSON `{"images": ["<base64 png/jpeg>", ...], ...其它参数}`（最多 MAX_BATCH_PAGES 页）。
        成功返回 `(payload, input_paths)`；校验失败时本方法已自行发送响应并返回 None。
        五线谱（Audiveris）与简谱（jianpu.py）两条整本识别路径共用这一份读取逻辑，
        避免两处各写一遍校验、漏掉其中一处。
        """
        content_type = self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
        if content_type != "application/json":
            self.send_json(415, {"error": "整本识别接口只接收 JSON。"})
            return None
        try:
            content_length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            content_length = 0
        if content_length <= 0 or content_length > MAX_BATCH_BYTES:
            self.send_json(413, {"error": "整本识别的图片总量为空或超过上限。"})
            return None
        image_bytes = self.rfile.read(content_length)
        if len(image_bytes) != content_length:
            self.send_json(400, {"error": "请求数据未完整接收，请重试。"})
            return None
        try:
            payload = json.loads(image_bytes.decode("utf-8"))
            encoded_pages = payload.get("images") or []
        except (ValueError, UnicodeDecodeError, AttributeError):
            self.send_json(400, {"error": "整本识别的请求格式不正确。"})
            return None
        if not isinstance(encoded_pages, list) or not encoded_pages:
            self.send_json(400, {"error": "整本识别至少需要一页图片。"})
            return None
        if len(encoded_pages) > MAX_BATCH_PAGES:
            self.send_json(400, {"error": "一次最多识别 {} 页。".format(MAX_BATCH_PAGES)})
            return None
        input_paths = []
        for index, encoded in enumerate(encoded_pages):
            if not isinstance(encoded, str):
                self.send_json(400, {"error": "整本识别的图片数据格式不正确。"})
                return None
            try:
                raw = base64.b64decode(encoded, validate=True)
            except (ValueError, binascii.Error):
                self.send_json(400, {"error": "整本识别中有图片解码失败。"})
                return None
            if raw.startswith(b"\x89PNG\r\n\x1a\n"):
                suffix = ".png"
            elif raw.startswith(b"\xff\xd8\xff"):
                suffix = ".jpg"
            else:
                self.send_json(400, {"error": "整本识别只支持 PNG 或 JPEG 图片。"})
                return None
            path = temporary_path / ("page%03d%s" % (index + 1, suffix))
            path.write_bytes(raw)
            input_paths.append(path)
        return payload, input_paths

    def run_audiveris_chunk(self, root, slot, page_paths):
        """在独立子进程里识别一组页面，返回 `(结果 {页号: 载荷}, 返回码, 日志尾部)`。

        每个分片有自己的输入目录、输出目录和临时目录（TMP/TEMP 指过去），
        所以多个分片可以真正并行，不会抢同一批中间文件。
        页号取自输入文件名 pageNNN，与分片顺序无关，合并时按页号还原即可。
        """
        chunk = root / ("chunk%d" % slot)
        chunk.mkdir()
        output_dir = chunk / "audiveris-out"
        output_dir.mkdir()
        inputs = []
        for path in page_paths:
            target = chunk / path.name
            try:
                # 硬链接：同一磁盘上不复制内容，几十毫秒就能建好 16 页的输入。
                if not target.exists():
                    os.link(path, target)
            except OSError:
                shutil.copyfile(path, target)
            inputs.append(str(target))
        audiveris = find_audiveris()
        process = subprocess.run(
            [audiveris, "-batch", "-transcribe", "-export", "-output", str(output_dir), "--"] + inputs,
            cwd=str(chunk),
            env=omr_child_env(chunk),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=MAX_BATCH_SECONDS,
            check=False,
        )
        detail = (process.stderr.decode("utf-8", errors="replace")
                  + process.stdout.decode("utf-8", errors="replace"))[-900:].strip()
        results = {}
        for path in page_paths:
            try:
                number = int(path.stem[4:])
            except ValueError:
                continue
            # 按「输入页序」找输出：Audiveris 用输入文件名（去扩展名）命名输出，
            # 也可能派生出别的名字，所以按前缀匹配。
            mxl_path = None
            for candidate in output_dir.rglob("*.mxl"):
                if candidate.stem.lower().startswith(path.stem.lower()):
                    mxl_path = candidate
                    break
            if mxl_path is None:
                results[number] = {"error": "第 {} 页没有识别出 MusicXML。".format(number)}
                continue
            if mxl_path.stat().st_size > MAX_MUSICXML_BYTES:
                results[number] = {"error": "第 {} 页的 MusicXML 超过 50 MB。".format(number)}
                continue
            result = read_musicxml_from_mxl(mxl_path)
            if isinstance(result, tuple):
                _message, error_payload = result
                results[number] = {"error": error_payload.get("error", "第 {} 页解析失败。".format(number))}
            else:
                results[number] = {"musicxml": result}
        return results, process.returncode, detail


    # ===== 前端性能遥测 =====
    # 页面把「复制声部 / 切八度 / 导出 / 列表重绘」等操作的耗时上报到这里，
    # 只写本机日志（.cache/perf/ui-perf.jsonl + 启动窗口），不联网、不收集乐谱内容。
    # 用途：用户说「卡」时，能直接看到是哪一步慢、在什么浏览器/多少音符的谱上慢。
    PERF_LOG_PATH = PROJECT_DIR / ".cache" / "perf" / "ui-perf.jsonl"

    def handle_perf_report(self):
        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
        except ValueError:
            self.send_json(400, {"error": "bad length"})
            return
        if length <= 0 or length > 64 * 1024:
            self.send_json(400, {"error": "bad size"})
            return
        try:
            raw = self.rfile.read(length)
            payload = json.loads(raw.decode("utf-8", "replace"))
        except Exception as error:  # noqa: BLE001  上报失败不影响使用
            self.send_json(400, {"error": "bad json: {!r}".format(error)})
            return
        if not isinstance(payload, dict):
            self.send_json(400, {"error": "bad payload"})
            return
        payload["serverAt"] = time.strftime("%Y-%m-%d %H:%M:%S")
        line = json.dumps(payload, ensure_ascii=False)
        try:
            self.PERF_LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
            with open(self.PERF_LOG_PATH, "a", encoding="utf-8") as handle:
                handle.write(line + "\n")
        except Exception as error:  # noqa: BLE001
            print("[ui-perf] 写日志失败：{!r}".format(error), flush=True)
        print("[ui-perf] " + line, flush=True)
        self.send_json(200, {"ok": True})

    def handle_audiveris_batch(self):
        """整本五线谱识别：把多页图片**一次**交给 Audiveris，共享同一个 JVM。

        为什么值得单独做一个接口：Audiveris 每次启动要付约 3 秒的 JVM/引擎初始化开销，
        每页还要重新加载谱表/符号模型。逐页调用时 16 页要付 16 次；合并成一次批量调用
        只需付 1 次。实测（2600px 页面，16 核机器）：
            单页接口 9.19 秒/页；一次 3 页 4.96 秒/页；一次 8 页 4.26 秒/页；
            一次 16 页 **2.49 秒/页**（合计 39.79 秒）。
        也就是说整本识别的速度是逐页识别的 3.7 倍。
        混合谱（部分页面是简谱）现在只批量送「有谱表的页」，其余页由前端跳过并提示。
        页数多时还会按 CPU/内存自适应拆给几个进程同时跑（见 omr_worker_count；
        16 核/32G 机器上 8 页实测：1 进程 171.5 秒 → 8 进程 **42.4 秒**，
        识别结果音符数完全一致）。

        请求体：JSON `{"images": ["<base64 png/jpeg>", ...]}`（最多 MAX_BATCH_PAGES 页）。
        响应：`{"pages": [{"musicxml": "..."} | {"error": "..."} , ...], "engine": "audiveris"}`。
        单页失败不会中断整批：失败的那一项带 error，其余照常返回（与前端「单页失败不中断」一致）。
        """
        if not find_audiveris():
            self.send_json(503, {"error": "未找到本机 Audiveris。", "reason": "engine-missing"})
            return
        try:
            with tempfile.TemporaryDirectory(prefix="pujian-omr-batch-") as temporary_dir:
                temporary_path = Path(temporary_dir)
                prepared = self.read_batch_images(temporary_path)
                if prepared is None:
                    return
                _payload, input_paths = prepared
                if not OMR_SLOT.acquire(timeout=OMR_QUEUE_WAIT_SECONDS):
                    self.send_json(503, {"error": "本机识谱任务正忙，请稍候重试。", "reason": "busy"})
                    return
                try:
                    workers = omr_worker_count(len(input_paths))
                    memory_gb = available_memory_gb()
                    print("[audiveris-batch] {} 页 → {} 进程（{} 核，可用内存 {}）".format(
                        len(input_paths), workers, os.cpu_count(),
                        "{:.1f} GB".format(memory_gb) if memory_gb is not None else "未知"), flush=True)
                    batch_started = time.perf_counter()
                    if workers > 1:
                        # 交错分配（第 1、3、5… 页给 0 号进程）：各分片页数最均衡。
                        chunks = [input_paths[index::workers] for index in range(workers)]
                        collected = {}
                        with ThreadPoolExecutor(max_workers=workers) as pool:
                            futures = [pool.submit(self.run_audiveris_chunk, temporary_path, slot, chunk)
                                       for slot, chunk in enumerate(chunks) if chunk]
                            for future in futures:
                                chunk_results, returncode, detail = future.result()
                                if detail:
                                    print("[audiveris-batch] 返回码 {}：\n{}".format(returncode, detail))
                                collected.update(chunk_results)
                        pages = [collected.get(number, {"error": "第 {} 页没有识别出 MusicXML。".format(number)})
                                 for number in range(1, len(input_paths) + 1)]
                    else:
                        results, returncode, detail = self.run_audiveris_chunk(temporary_path, 0, input_paths)
                        if detail:
                            print("[audiveris-batch] 返回码 {}：\n{}".format(returncode, detail))
                        pages = [results.get(number, {"error": "第 {} 页没有识别出 MusicXML。".format(number)})
                                 for number in range(1, len(input_paths) + 1)]
                    print("[audiveris-batch] 识别完成：{} 页 / {} 进程，耗时 {:.1f} 秒".format(
                        len(input_paths), workers, time.perf_counter() - batch_started), flush=True)
                    if not pages:
                        pages = [{"error": "整本识别没有返回结果。"}]
                    # 附带本次批量的进程数/耗时（前端不依赖，但测量脚本与排查问题时有用）。
                    self.send_json(200, {
                        "pages": pages,
                        "engine": "audiveris",
                        "workers": workers,
                        "elapsedMs": round((time.perf_counter() - batch_started) * 1000),
                    })
                finally:
                    OMR_SLOT.release()
        except subprocess.TimeoutExpired:
            self.send_json(504, {"error": "整本识别超时，已停止处理。"})
        except Exception as error:
            print("[pujian] 整本识别接口出错：{!r}".format(error))
            self.send_json(500, {"error": "本机整本识别接口出错，详情见启动窗口。"})

    def handle_jianpu_batch(self):
        """整本简谱识别：把多页图片**一次**交给 jianpu.py。

        为什么值得单独做一个接口：每页单独调一次 jianpu.py，都要付一次
        Python 启动 + numpy/cv2 导入 + 数字模板渲染的开销（实测约 0.42 秒/页）；
        一次传多页则只在开头付一次，之后每页只花识别本身的时间。
        实测同一批页面：逐页 0.42 秒/页 → 一次批量 **0.09 秒/页**（约 4.6 倍）。

        请求体：JSON `{"images": ["<base64 png/jpeg>", ...], "do": 65, "beats": 4}`
        （`do` = 1=X 中 X 的 MIDI 音高，`beats` = 每小节拍数）。
        响应：`{"pages": [{...音符模型...} | {"error": "..."}], "engine": "jianpu"}`。
        """
        if not JIANPU_SCRIPT.is_file():
            self.send_json(503, {"error": "未找到简谱识别模块 jianpu.py。", "reason": "engine-missing"})
            return
        try:
            with tempfile.TemporaryDirectory(prefix="pujian-jianpu-batch-") as temporary_dir:
                temporary_path = Path(temporary_dir)
                prepared = self.read_batch_images(temporary_path)
                if prepared is None:
                    return
                payload, input_paths = prepared
                try:
                    do_midi = int(payload.get("do", 65))
                    beats = float(payload.get("beats", 4))
                except (TypeError, ValueError):
                    self.send_json(400, {"error": "简谱整本识别的调号/拍号参数无效。"})
                    return
                if not 0 <= do_midi <= 127 or not 1 <= beats <= 16:
                    self.send_json(400, {"error": "简谱整本识别的调号/拍号超出范围。"})
                    return
                if not OMR_SLOT.acquire(timeout=OMR_QUEUE_WAIT_SECONDS):
                    self.send_json(503, {"error": "本机识谱任务正忙，请稍候重试。", "reason": "busy"})
                    return
                try:
                    process = subprocess.run(
                        [find_jianpu_python(), str(JIANPU_SCRIPT), "--batch",
                         "--do", str(do_midi), "--beats", str(beats)]
                        + [str(path) for path in input_paths],
                        cwd=str(PROJECT_DIR),
                        env=omr_child_env(temporary_path),
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        timeout=MAX_JIANPU_BATCH_SECONDS,
                        check=False,
                    )
                    stdout = process.stdout.decode("utf-8", errors="replace").strip()
                    stderr = process.stderr.decode("utf-8", errors="replace")[-800:].strip()
                    try:
                        parsed = json.loads(stdout) if stdout else {}
                    except json.JSONDecodeError:
                        parsed = {}
                    pages = parsed.get("pages")
                    if not isinstance(pages, list) or len(pages) != len(input_paths):
                        if stderr or stdout:
                            print("[jianpu-batch] 返回码 {}：\n{}\n{}".format(process.returncode, stderr, stdout[:800]))
                        if process.returncode == 2:
                            self.send_json(503, {
                                "error": "简谱识别所需的组件没装好（缺 opencv-python / Pillow）。"
                                         "请按 README 里「安装 homr」那一步装好后再试。",
                                "reason": "engine-missing",
                            })
                        else:
                            self.send_json(500, {"error": "本机简谱整本识别出错，详情见启动窗口。"})
                        return
                    normalized = []
                    for index, page in enumerate(pages):
                        if isinstance(page, dict) and not page.get("error"):
                            normalized.append(page)
                        else:
                            message = (page or {}).get("error") if isinstance(page, dict) else None
                            normalized.append({"error": message or "第 {} 页没有读出简谱音符。".format(index + 1)})
                    self.send_json(200, {"pages": normalized, "engine": "jianpu"})
                finally:
                    OMR_SLOT.release()
        except subprocess.TimeoutExpired:
            self.send_json(504, {"error": "整本简谱识别超时，已停止处理。"})
        except Exception as error:
            print("[pujian] 整本简谱识别接口出错：{!r}".format(error))
            self.send_json(500, {"error": "本机整本简谱识别接口出错，详情见启动窗口。"})

    def run_homr(self, input_path, temporary_path):
        """把一张谱表裁片交给 homr 识别（逐行识别流程）。"""
        homr = find_homr()
        if not homr:
            # 与"任务繁忙"区分开：前者需要前端改用估算兜底，后者只需稍后重试。
            self.send_json(503, {"error": "未找到本机 homr 命令。", "reason": "engine-missing"})
            return
        process = subprocess.run(
            [homr, str(input_path)],
            cwd=str(temporary_path),
            env=omr_child_env(temporary_path),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=300,
            check=False,
        )
        output_files = sorted(
            path for path in temporary_path.rglob("*")
            if path.is_file() and path.suffix.lower() in (".musicxml", ".xml")
        )
        if not output_files:
            detail = process.stderr.decode("utf-8", errors="replace")[-1200:].strip()
            if detail:
                # 详情只写到本地控制台，不回传给页面，避免泄露本机路径与用户名。
                print("[homr] 识谱失败，返回码 {}：\n{}".format(process.returncode, detail))
            # "No noteheads found" 表示这一行谱表本来就没有符头（整行休止、
            # 或该声部尚未进入），属于正常结果而非故障：返回 200 + 标记，
            # 让前端按空谱表处理，也避免浏览器控制台出现无意义的报错。
            if "No noteheads found" in detail:
                self.send_json(200, {
                    "empty": True,
                    "message": "这一行谱表没有音符（整行休止或该声部尚未进入）。",
                })
                return
            if process.returncode != 0:
                message = "本机识谱引擎执行失败（返回码 {}），详情见启动窗口。".format(process.returncode)
            else:
                message = "本机识谱引擎没有生成 MusicXML 结果。"
            self.send_json(422, {"error": message})
            return
        output_path = output_files[0]
        if output_path.stat().st_size > MAX_MUSICXML_BYTES:
            self.send_json(413, {"error": "本机识谱输出的 MusicXML 超过 50 MB。"})
            return
        musicxml = output_path.read_text(encoding="utf-8-sig")
        self.send_json(200, {"musicxml": musicxml, "engine": "homr"})

    def handle_jianpu(self):
        """简谱（数字谱）识别：把整页交给 jianpu.py，返回内部音符模型（不生成 MusicXML）。"""
        query = parse_qs(urlsplit(self.path).query)
        try:
            do_midi = int(query.get("do", ["65"])[0])
            beats = float(query.get("beats", ["4"])[0])
        except ValueError:
            self.send_json(400, {"error": "简谱识别的调号/拍号参数无效。"})
            return
        if not 0 <= do_midi <= 127 or not 1 <= beats <= 16:
            self.send_json(400, {"error": "简谱识别的调号/拍号超出范围。"})
            return
        if not JIANPU_SCRIPT.is_file():
            self.send_json(503, {"error": "未找到简谱识别模块 jianpu.py。", "reason": "engine-missing"})
            return
        body = self.read_image_body()
        if body is None:
            return
        image_bytes, suffix = body

        if not OMR_SLOT.acquire(timeout=OMR_QUEUE_WAIT_SECONDS):
            self.send_json(503, {"error": "本机识谱任务正忙，请稍候重试。", "reason": "busy"})
            return
        try:
            with tempfile.TemporaryDirectory(prefix="pujian-jianpu-") as temporary_dir:
                input_path = Path(temporary_dir) / ("page" + suffix)
                input_path.write_bytes(image_bytes)
                process = subprocess.run(
                    [find_jianpu_python(), str(JIANPU_SCRIPT), str(input_path),
                     "--do", str(do_midi), "--beats", str(beats)],
                    cwd=str(PROJECT_DIR),
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    timeout=180,
                    check=False,
                )
                stdout = process.stdout.decode("utf-8", errors="replace").strip()
                stderr = process.stderr.decode("utf-8", errors="replace")[-800:].strip()
                try:
                    payload = json.loads(stdout) if stdout else {}
                except json.JSONDecodeError:
                    payload = {}
                if payload.get("error"):
                    # 引擎自报缺依赖（返回码 2）时用 engine-missing，与"任务繁忙"区分开，
                    # 前端据此提示用户装依赖而不是盲目重试。
                    print("[jianpu] 简谱识别不可用：\n{}".format(stderr or payload["error"]))
                    # 不要把引擎的原始 error 直接回给浏览器：它可能含本机绝对路径
                    # （例如「无法读取图片：C:\Users\…\page.png」）。这里只按返回码给结论。
                    if process.returncode == 2:
                        self.send_json(503, {
                            "error": "简谱识别所需的组件没装好（缺 opencv-python / Pillow）。"
                                     "请按 README 里「安装 homr」那一步装好后再试。",
                            "reason": "engine-missing",
                        })
                    else:
                        self.send_json(503, {
                            "error": "本机简谱识别暂时不可用，详情见启动窗口。",
                            "reason": "engine-error",
                        })
                    return
                if process.returncode != 0 or not payload:
                    if stderr:
                        print("[jianpu] 简谱识别失败，返回码 {}：\n{}".format(process.returncode, stderr))
                    self.send_json(500, {"error": "本机简谱识别出错，详情见启动窗口。"})
                    return
                if not payload.get("parts"):
                    self.send_json(422, {
                        "error": "这一页没有读出简谱音符（可能不是简谱页面，或图片不清晰）。",
                        "warnings": payload.get("warnings", []),
                    })
                    return
                self.send_json(200, payload)
        except subprocess.TimeoutExpired:
            self.send_json(504, {"error": "简谱识别超过 3 分钟，已停止处理。"})
        except Exception as error:
            print("[jianpu] 简谱识别接口出错：{!r}".format(error))
            self.send_json(500, {"error": "本机简谱识别接口出错，详情见启动窗口。"})
        finally:
            OMR_SLOT.release()


def resolve_port():
    """决定监听端口：默认 0（由系统挑一个空闲端口，避免和其它软件抢端口）。

    需要固定端口时（例如自动化测试），可以用 `--port 4492` 或环境变量 `PUJIAN_PORT=4492`。
    非法值一律退回 0，不影响正常启动。
    """
    raw = os.environ.get("PUJIAN_PORT", "").strip()
    arguments = sys.argv[1:]
    for index, argument in enumerate(arguments):
        if argument == "--port" and index + 1 < len(arguments):
            raw = arguments[index + 1]
        elif argument.startswith("--port="):
            raw = argument.split("=", 1)[1]
    try:
        port = int(raw) if raw else 0
    except ValueError:
        return 0
    return port if 0 <= port <= 65535 else 0


server = ThreadingHTTPServer(("127.0.0.1", resolve_port()), ProjectHandler)
url = "http://127.0.0.1:{}/".format(server.server_address[1])

print("谱见已启动：{}".format(url))
print("保持此窗口打开即可使用；按 Ctrl+C 停止。")
if not os.environ.get("PUJIAN_NO_BROWSER"):
    threading.Timer(0.7, lambda: webbrowser.open(url)).start()

try:
    server.serve_forever()
except KeyboardInterrupt:
    print("\n谱见已停止。")
finally:
    # 正在跑的转写子进程不能留下（否则关掉窗口后它还在吃 CPU）。
    audio_score.stop_all_processes()
    server.server_close()
