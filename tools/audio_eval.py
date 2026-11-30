"""听歌制谱质量评估：把转写 MIDI 与参考 MIDI 对比，算 note F1。

定义（与 docs-听歌制谱-20261201.md 一致）：
  · 音高完全相同、onset 相差 ≤ --tolerance（默认 0.1 秒）才算命中；
  · 贪心一对一匹配（按 onset 排序，优先匹配时间最近的未占用音符）；
  · P = 命中 / 转写音符数，R = 命中 / 参考音符数，F1 = 2PR/(P+R)。

用法：
  # 单条分轨：参考谱里第 3 条轨 vs 转写结果
  python tools/audio_eval.py --reference 喵卡贝拉.mid --track 3 --pred miao-3.mid

  # 整份对比（所有轨一起）
  python tools/audio_eval.py --reference ref.mid --pred pred.mid

  # 批量：目录下每个 .mid 都对参考谱整份比一次
  python tools/audio_eval.py --reference ref.mid --dir .cache/audio/eval --json report.json

注意：--track 是 1 起（人看的顺序，空轨也算一条）；--pred-track 同理。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import audio_score  # noqa: E402


def load_notes(path: Path, track: int | None, pred_track: int | None = None,
               pitch_range: tuple[int, int] | None = None) -> list:
    """读一份 MIDI，展开成 [{onset, pitch}]（秒）。"""
    analysis = audio_score.read_midi_analysis(path)
    division = analysis["division"]
    tempos = analysis["tempos"]
    tracks = analysis["tracks"]
    index = pred_track if pred_track is not None else track
    selected = tracks
    if index is not None:
        if not 1 <= index <= len(tracks):
            raise SystemExit("--track 超出范围：这份 MIDI 只有 {} 条轨。".format(len(tracks)))
        selected = [tracks[index - 1]]
    notes = []
    for item in selected:
        for note in item["notes"]:
            pitch = note["pitch"]
            if pitch_range and not (pitch_range[0] <= pitch <= pitch_range[1]):
                continue
            notes.append({
                "pitch": pitch,
                "onset": round(audio_score.tick_to_seconds(division, tempos, note["startTick"]), 6),
            })
    return notes


def note_f1(reference: list, predicted: list, tolerance: float) -> dict:
    """贪心一对一匹配，返回 precision/recall/F1 与命中数。"""
    reference = sorted(reference, key=lambda item: (item["onset"], item["pitch"]))
    predicted = sorted(predicted, key=lambda item: (item["onset"], item["pitch"]))
    used = [False] * len(reference)
    matched = 0
    for note in predicted:
        best = -1
        best_delta = None
        for index, candidate in enumerate(reference):
            if used[index] or candidate["pitch"] != note["pitch"]:
                continue
            delta = abs(candidate["onset"] - note["onset"])
            if delta > tolerance:
                continue
            if best_delta is None or delta < best_delta:
                best = index
                best_delta = delta
        if best >= 0:
            used[best] = True
            matched += 1
    precision = matched / len(predicted) if predicted else 0.0
    recall = matched / len(reference) if reference else 0.0
    f1 = 2 * precision * recall / (precision + recall) if (precision + recall) else 0.0
    return {
        "reference": len(reference),
        "predicted": len(predicted),
        "matched": matched,
        "precision": round(precision, 4),
        "recall": round(recall, 4),
        "f1": round(f1, 4),
        "tolerance": tolerance,
    }


def evaluate_file(reference_path: Path, pred_path: Path, args) -> dict:
    reference = load_notes(reference_path, args.track, None, args.pitch_range)
    predicted = load_notes(pred_path, None, args.pred_track, args.pitch_range)
    result = note_f1(reference, predicted, args.tolerance)
    result["referenceFile"] = str(reference_path)
    result["predictedFile"] = str(pred_path)
    result["track"] = args.track
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description="听歌制谱 note F1 评估")
    parser.add_argument("--reference", required=True, help="参考 MIDI（人工核对/原始分轨导出的 .mid）")
    parser.add_argument("--pred", help="待评估的转写 MIDI")
    parser.add_argument("--dir", help="批量：目录下所有 .mid 都与参考谱比一次")
    parser.add_argument("--track", type=int, help="参考谱用第几条轨（1 起）")
    parser.add_argument("--pred-track", type=int, help="转写结果用第几条轨（1 起，默认全部）")
    parser.add_argument("--pitch-range", nargs=2, type=int, metavar=("LO", "HI"),
                        help="只评估这个音高范围（MIDI 编号，例如 55 79）")
    parser.add_argument("--tolerance", type=float, default=0.1, help="onset 容差（秒，默认 0.1）")
    parser.add_argument("--json", dest="json_out", help="把结果写入 JSON 文件")
    args = parser.parse_args()

    reference_path = Path(args.reference)
    if not reference_path.is_file():
        raise SystemExit("找不到参考 MIDI：{}".format(reference_path))

    results = []
    if args.dir:
        for path in sorted(Path(args.dir).glob("*.mid")):
            result = evaluate_file(reference_path, path, args)
            results.append(result)
            print("{:<42} F1={:.3f}  P={:.3f}  R={:.3f}  (参考 {} / 转写 {} / 命中 {})".format(
                path.name, result["f1"], result["precision"], result["recall"],
                result["reference"], result["predicted"], result["matched"]))
    else:
        if not args.pred:
            raise SystemExit("请给 --pred，或用 --dir 批量评估。")
        result = evaluate_file(reference_path, Path(args.pred), args)
        results.append(result)
        print("参考 {} 个音 · 转写 {} 个音 · 命中 {} 个".format(
            result["reference"], result["predicted"], result["matched"]))
        print("precision={:.3f}  recall={:.3f}  F1={:.3f}（容差 {} 秒）".format(
            result["precision"], result["recall"], result["f1"], result["tolerance"]))

    if args.json_out:
        Path(args.json_out).write_text(json.dumps(results, ensure_ascii=False, indent=1), encoding="utf-8")
        print("结果已写入", args.json_out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
