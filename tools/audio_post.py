"""听歌制谱的后处理：自动时间对齐与速度修正（在音频环境里运行）。

为什么单独放一个脚本：
  · 主服务（serve.py）只依赖标准库；torch/librosa/mido 只装在音频环境；
  · 本脚本失败不影响转写结果：audio_score 会记录警告并保留原始 MIDI。

用法：
  python tools/audio_post.py tempo  <normalized.wav>
  python tools/audio_post.py refine <normalized.wav> <score.mid> [--bpm 147.7]

输出：一行 JSON（最后一行），供 audio_score 解析。
  tempo:  {"ok": true, "bpm": 147.7}
  refine: {"ok": true, "alignmentSeconds": -0.325, "tempoFixed": true,
           "bpm": 147.7, "notes": 324, "polyphonic": 3, "clamped": 0}

算法：
  1. 用谱通量（spectral flux）算音频起音包络；
  2. 把 MIDI 的音符起点当成脉冲串，在 ±0.8 秒内找让包络平均能量最大的整体位移；
  3. 位移只在置信度足够（≥ 0.02 秒且明显优于不移位）时应用；
  4. 如果引擎没检测到节拍（MIDI 是 120 BPM 占位、没有拍号）而本脚本测到了速度，
     就把速度改成测到的值，并把所有事件按秒重排（音画同步不变）。
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

import numpy as np

try:
    import librosa
    import mido
    import soundfile as sf
    import torch
    import torchaudio
except Exception as error:  # noqa: BLE001 - 缺依赖时优雅跳过
    print(json.dumps({"ok": False, "skipped": "缺少后处理依赖：{!r}".format(error)}, ensure_ascii=False))
    raise SystemExit(0)

FPS = 22050 / 256
MAX_SHIFT = 0.8


# ---------------------------------------------------------------------------
# 音频分析
# ---------------------------------------------------------------------------

def load_mono(path: Path, sr: int) -> np.ndarray:
    wave, source_sr = sf.read(str(path), dtype="float32", always_2d=True)
    mono = torch.tensor(wave.mean(axis=1))
    if source_sr != sr:
        mono = torchaudio.functional.resample(mono, source_sr, sr)
    return mono.numpy()


def onset_envelope(path: Path) -> np.ndarray:
    """22.05kHz 谱通量包络，归一化到 [0,1]。"""
    mono = torch.tensor(load_mono(path, 22050))
    spectrum = torch.stft(
        mono, n_fft=1024, hop_length=256, window=torch.hann_window(1024), return_complex=True,
    ).abs()
    logmag = torch.log1p(spectrum)
    flux = torch.relu(logmag[:, 1:] - logmag[:, :-1]).sum(dim=0).numpy()
    flux = np.convolve(flux, np.ones(3) / 3.0, mode="same")
    peak = float(flux.max()) if len(flux) else 0.0
    return flux / peak if peak > 0 else flux


def estimate_bpm(path: Path) -> float:
    mono, sr = librosa.load(str(path), sr=22050, mono=True)
    onset = librosa.onset.onset_strength(y=mono, sr=sr, hop_length=256)
    tempo = librosa.feature.tempo(onset_envelope=onset, sr=sr, hop_length=256, aggregate=np.median)
    return round(float(np.atleast_1d(tempo)[0]), 2)


def estimate_shift(onsets: list[float], envelope: np.ndarray):
    """返回 (shift 秒, 是否置信)。"""
    if not onsets or not len(envelope):
        return 0.0, False
    frames = np.round(np.asarray(onsets) * FPS).astype(int)
    scores = {}
    for step in range(-int(MAX_SHIFT * FPS), int(MAX_SHIFT * FPS) + 1):
        shifted = frames + step
        valid = (shifted >= 0) & (shifted < len(envelope))
        if valid.any():
            scores[step] = float(envelope[shifted[valid]].mean())
    if not scores:
        return 0.0, False
    best_step = max(scores, key=scores.get)
    zero = scores.get(0, 0.0)
    best = scores[best_step]
    shift = best_step / FPS
    confident = abs(shift) >= 0.02 and best > zero * 1.15 and best > 0.002
    return round(shift, 4), confident


# ---------------------------------------------------------------------------
# MIDI 时间换算
# ---------------------------------------------------------------------------

def tempo_map(mid: mido.MidiFile):
    """[(tick, tempo_us_per_beat)]，按 tick 升序。"""
    events = []
    for track in mid.tracks:
        tick = 0
        for message in track:
            tick += message.time
            if message.type == "set_tempo":
                events.append((tick, message.tempo))
    if not events:
        events = [(0, 500000)]
    events.sort(key=lambda item: item[0])
    if events[0][0] != 0:
        events.insert(0, (0, 500000))
    return events


def tick_to_seconds(tick: float, tpb: int, tempos) -> float:
    seconds = 0.0
    previous_tick = 0
    previous_tempo = tempos[0][1]
    for change_tick, tempo in tempos:
        if change_tick <= previous_tick:
            previous_tempo = tempo
            continue
        if tick <= change_tick:
            break
        seconds += mido.tick2second(change_tick - previous_tick, tpb, previous_tempo)
        previous_tick = change_tick
        previous_tempo = tempo
    return seconds + mido.tick2second(max(0.0, tick - previous_tick), tpb, previous_tempo)


def seconds_to_tick(seconds: float, tpb: int, tempos) -> int:
    tick = 0
    previous_tick = 0
    previous_tempo = tempos[0][1]
    for change_tick, tempo in tempos:
        if change_tick <= previous_tick:
            previous_tempo = tempo
            continue
        segment = mido.tick2second(change_tick - previous_tick, tpb, previous_tempo)
        if seconds < segment:
            break
        seconds -= segment
        tick = change_tick
        previous_tick = change_tick
        previous_tempo = tempo
    return int(round(tick + mido.second2tick(seconds, tpb, previous_tempo)))


def collect_notes(mid: mido.MidiFile):
    """返回 [(start_seconds, end_seconds)]，用于求位移。"""
    return [(note["start"], note["end"]) for note in note_records(mid)]


def note_records(mid: mido.MidiFile):
    """把 MIDI 展开成音符记录（秒）：track/channel/pitch/start/end/velocity。"""
    tempos = tempo_map(mid)
    tpb = mid.ticks_per_beat
    records = []
    for track_index, track in enumerate(mid.tracks):
        tick = 0
        open_notes = {}
        for message in track:
            tick += message.time
            if message.type == "note_on" and message.velocity > 0:
                open_notes.setdefault((message.channel, message.note), []).append((tick, message.velocity))
            elif message.type == "note_off" or (message.type == "note_on" and message.velocity == 0):
                key = (message.channel, message.note)
                if open_notes.get(key):
                    start, velocity = open_notes[key].pop(0)
                    records.append({
                        "track": track_index,
                        "channel": message.channel,
                        "pitch": message.note,
                        "start": tick_to_seconds(start, tpb, tempos),
                        "end": tick_to_seconds(tick, tpb, tempos),
                        "velocity": velocity,
                    })
    return records


def clean_midi(path: Path, out_path: Path, scale: float = 0.65, gap: float = 0.025):
    """修正「时值偏长」：缩短到 scale 倍，并截到同轨下一个音起音前 gap 秒。

    逐轨处理：不同乐器的音本来就可以重叠，不会互相截断。
    """
    import shutil

    mid = mido.MidiFile(str(path))
    records = note_records(mid)
    tracks = {note["track"] for note in records}
    if not records:
        shutil.copyfile(path, out_path)
        return {"ok": True, "skipped": "空谱不改时值", "notes": 0}

    tempos = tempo_map(mid)
    tpb = mid.ticks_per_beat
    scaled = 0
    clipped = 0
    for track_index in tracks:
        notes = sorted((note for note in records if note["track"] == track_index),
                       key=lambda note: note["start"])
        wanted = []
        for index, note in enumerate(notes):
            duration = max(0.05, (note["end"] - note["start"]) * scale)
            end = note["start"] + duration
            if index + 1 < len(notes):
                limit = notes[index + 1]["start"] - gap
                if end > limit:
                    end = limit
                    clipped += 1
            if end <= note["start"] + 0.01:
                end = note["start"] + 0.05
            else:
                scaled += 1
            wanted.append((note["start"], end, note["pitch"], note["velocity"], note["channel"]))

        track = mid.tracks[track_index]
        events = []
        tick = 0
        for message in track:
            tick += message.time
            if message.type in ("note_on", "note_off"):
                continue
            if message.type == "end_of_track":
                continue
            events.append((tick, 1 if message.type != "note_on" else 2, message))
        for start, end, pitch, velocity, channel in wanted:
            start_tick = seconds_to_tick(start, tpb, tempos)
            end_tick = max(start_tick + 1, seconds_to_tick(end, tpb, tempos))
            events.append((start_tick, 2, mido.Message(
                "note_on", note=pitch, velocity=velocity or 100, channel=channel, time=0)))
            events.append((end_tick, 0, mido.Message(
                "note_off", note=pitch, velocity=0, channel=channel, time=0)))
        events.sort(key=lambda item: (item[0], item[1]))
        track_out = mido.MidiTrack()
        last_tick = 0
        for new_tick, _, message in events:
            message.time = max(0, new_tick - last_tick)
            last_tick = max(last_tick, new_tick)
            track_out.append(message)
        track_out.append(mido.MetaMessage("end_of_track", time=0))
        mid.tracks[track_index] = track_out

    mid.save(str(out_path))
    return {"ok": True, "notes": len(records), "scaled": scaled, "clipped": clipped,
            "scale": scale, "gap": gap}


def merge_midi(base_path: Path, extra_path: Path, out_path: Path, tolerance: float = 0.1):
    """把第二份转写的「新增音符」并进第一份，保住第一份的轨道/音色/速度图。

    只在两份都最多一条有音符的轨道时融合；多轨混音直接复制第一份（避免串轨）。
    """
    import shutil

    base = mido.MidiFile(str(base_path))
    extra = mido.MidiFile(str(extra_path))
    base_notes = note_records(base)
    extra_notes = note_records(extra)
    base_tracks = {note["track"] for note in base_notes}
    extra_tracks = {note["track"] for note in extra_notes}
    if not base_notes:
        shutil.copyfile(extra_path, out_path)
        return {"ok": True, "merged": len(extra_notes), "base": 0, "extra": len(extra_notes)}
    # 单声部/分轨素材可能被模型拆成两条重叠轨（实测主唱会这样）；
    # 这种仍可安全融合。真正的多轨混音（>2 条有音符的轨道）不融合，避免串轨。
    if len(base_tracks) > 2 or len(extra_tracks) > 2:
        shutil.copyfile(base_path, out_path)
        return {"ok": True, "skipped": "多轨混音不融合", "merged": 0,
                "base": len(base_notes), "extra": len(extra_notes)}

    track_index = max(base_tracks, key=lambda index: sum(1 for note in base_notes if note["track"] == index))
    channel = base_notes[0]["channel"]
    added = []
    for note in extra_notes:
        if not any(item["pitch"] == note["pitch"] and abs(item["start"] - note["start"]) <= tolerance
                   for item in base_notes):
            added.append(note)
    if not added:
        shutil.copyfile(base_path, out_path)
        return {"ok": True, "merged": 0, "base": len(base_notes), "extra": len(extra_notes)}

    tempos = tempo_map(base)
    tpb = base.ticks_per_beat
    events = []
    tick = 0
    for message in base.tracks[track_index]:
        tick += message.time
        if message.type == "end_of_track":
            continue
        priority = 0 if message.type == "note_off" else (1 if message.type not in ("note_on",) else 2)
        events.append((tick, priority, message))
    for note in added:
        start_tick = seconds_to_tick(note["start"], tpb, tempos)
        end_tick = max(start_tick + 1, seconds_to_tick(note["end"], tpb, tempos))
        events.append((start_tick, 2, mido.Message(
            "note_on", note=note["pitch"], velocity=note["velocity"] or 100, channel=channel, time=0)))
        events.append((end_tick, 0, mido.Message(
            "note_off", note=note["pitch"], velocity=0, channel=channel, time=0)))

    events.sort(key=lambda item: (item[0], item[1]))
    track_out = mido.MidiTrack()
    last_tick = 0
    for new_tick, _, message in events:
        message.time = max(0, new_tick - last_tick)
        last_tick = max(last_tick, new_tick)
        track_out.append(message)
    track_out.append(mido.MetaMessage("end_of_track", time=0))
    base.tracks[track_index] = track_out
    base.save(str(out_path))
    return {"ok": True, "merged": len(added), "base": len(base_notes), "extra": len(extra_notes)}


def polyphony(notes) -> int:
    events = []
    for start, end in notes:
        events.append((start, 1))
        events.append((max(start + 1e-4, end), -1))
    events.sort(key=lambda item: (item[0], item[1]))
    current = maximum = 0
    for _, delta in events:
        current += delta
        maximum = max(maximum, current)
    return maximum


def grid_fit(onsets, bpm: float, tolerance: float = 0.05) -> float:
    """音符起点落在 1/16 网格 ±tolerance 秒内的比例（判断是否恒定速度）。"""
    if not onsets or not bpm:
        return 0.0
    step = 60.0 / bpm / 4.0
    residuals = [abs(value / step - round(value / step)) * step for value in onsets]
    return sum(1 for value in residuals if value <= tolerance) / len(residuals)


def tempo_stats(tempos) -> tuple[float, float]:
    bpms = [60_000_000 / tempo for _, tempo in tempos]
    median = float(np.median(bpms))
    spread = float(np.percentile(bpms, 75) - np.percentile(bpms, 25))
    return median, spread / median if median else 0.0


# ---------------------------------------------------------------------------
# 重写 MIDI
# ---------------------------------------------------------------------------

def rewrite(mid_path: Path, shift_seconds: float, bpm: float | None):
    mid = mido.MidiFile(str(mid_path))
    tpb = mid.ticks_per_beat
    old_tempos = tempo_map(mid)
    notes = collect_notes(mid)
    poly = polyphony(notes)
    median_bpm, variation = tempo_stats(old_tempos)
    fit = grid_fit([start + shift_seconds for start, _ in notes], bpm or 0.0)

    placeholder = all(abs(tempo - 500000) <= 1 for _, tempo in old_tempos)
    # 只在「速度是 120 占位或速度图明显抖动」且「音符高度贴合恒定 1/16 网格」时平滑：
    # 真正的变速曲（比如 138→80→85）网格贴合度会很低，不会被误伤。
    tempo_fixed = bool(
        bpm and fit >= 0.85
        and (abs(bpm - 120.0) > 1.0 if placeholder else variation > 0.03)
    )
    new_tempos = [(0, mido.bpm2tempo(bpm))] if tempo_fixed else old_tempos
    signature = (4, 4)
    for track in mid.tracks:
        for message in track:
            if message.type == "time_signature":
                signature = (message.numerator, message.denominator)
                break

    # 先把每个事件换成（秒，消息）的绝对时间；非音符事件也要跟着走，避免歌词/标记错位。
    rebuilt = []
    for track_index, track in enumerate(mid.tracks):
        tick = 0
        events = []
        for message in track:
            tick += message.time
            seconds = tick_to_seconds(tick, tpb, old_tempos)
            if message.type == "set_tempo" and tempo_fixed:
                continue
            if message.type == "time_signature" and tempo_fixed:
                continue
            if message.type == "end_of_track":
                continue
            if message.type in ("note_on", "note_off") or (
                    message.type == "note_on" and message.velocity == 0):
                events.append((seconds, 1, message))
            else:
                events.append((seconds, 0, message))
        rebuilt.append(events)

    new_tracks = []
    clamped = 0
    for track_index, events in enumerate(rebuilt):
        messages = []
        if track_index == 0 and tempo_fixed:
            messages.append((0, mido.MetaMessage("set_tempo", tempo=mido.bpm2tempo(bpm), time=0)))
            messages.append((0, mido.MetaMessage(
                "time_signature", numerator=signature[0], denominator=signature[1], time=0)))
        events.sort(key=lambda item: (item[0], item[1]))
        for seconds, _, message in events:
            if message.type in ("note_on", "note_off"):
                if seconds + shift_seconds < 0:
                    clamped += 1
                target = max(0.0, seconds + shift_seconds)
            else:
                target = max(0.0, seconds)
            new_tick = seconds_to_tick(target, tpb, new_tempos)
            messages.append((new_tick, message))
        # 同 tick 的顺序：元事件 → note_off → note_on，避免零长度重叠。
        messages.sort(key=lambda item: (
            item[0],
            0 if item[1].type not in ("note_on", "note_off") else (1 if item[1].type == "note_off" else 2),
        ))
        track_out = mido.MidiTrack()
        last_tick = 0
        for new_tick, message in messages:
            message.time = max(0, new_tick - last_tick)
            last_tick = max(last_tick, new_tick)
            track_out.append(message)
        track_out.append(mido.MetaMessage("end_of_track", time=0))
        new_tracks.append(track_out)

    mid.tracks = new_tracks
    mid.save(str(mid_path))
    return {
        "alignmentSeconds": shift_seconds,
        "tempoFixed": tempo_fixed,
        "bpm": round(bpm, 2) if tempo_fixed else None,
        "tempoMedian": round(median_bpm, 2),
        "tempoVariation": round(variation, 4),
        "gridFit": round(fit, 4),
        "notes": len(notes),
        "polyphonic": poly,
        "clamped": clamped,
    }


# ---------------------------------------------------------------------------
# 命令行
# ---------------------------------------------------------------------------

def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["tempo", "refine", "merge", "clean"])
    parser.add_argument("wav")
    parser.add_argument("midi", nargs="?")
    parser.add_argument("--bpm", type=float, default=None)
    parser.add_argument("--output", default=None)
    parser.add_argument("--scale", type=float, default=0.65)
    parser.add_argument("--gap", type=float, default=0.025)
    args = parser.parse_args()

    if args.mode == "tempo":
        print(json.dumps({"ok": True, "bpm": estimate_bpm(Path(args.wav))}, ensure_ascii=False))
        return 0

    if args.mode == "merge":
        if not args.midi or not args.output:
            print(json.dumps({"ok": False, "skipped": "merge 需要 base/extra/--output"}, ensure_ascii=False))
            return 0
        result = merge_midi(Path(args.wav), Path(args.midi), Path(args.output))
        print(json.dumps(result, ensure_ascii=False))
        return 0

    if args.mode == "clean":
        output = Path(args.output) if args.output else Path(args.wav)
        result = clean_midi(Path(args.wav), output, scale=args.scale, gap=args.gap)
        print(json.dumps(result, ensure_ascii=False))
        return 0

    if not args.midi:
        print(json.dumps({"ok": False, "skipped": "refine 需要 MIDI 路径"}, ensure_ascii=False))
        return 0

    wav = Path(args.wav)
    midi = Path(args.midi)
    mid = mido.MidiFile(str(midi))
    notes = collect_notes(mid)
    envelope = onset_envelope(wav)
    shift, confident = estimate_shift([start for start, _ in notes], envelope)
    if not confident:
        shift = 0.0
    bpm = args.bpm if args.bpm and 40 <= args.bpm <= 240 else None
    if bpm is None:
        try:
            bpm = estimate_bpm(wav)
        except Exception:
            bpm = None
    result = rewrite(midi, shift, bpm)
    result.update({"ok": True, "confident": confident, "polyphonic": polyphony(notes)})
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
