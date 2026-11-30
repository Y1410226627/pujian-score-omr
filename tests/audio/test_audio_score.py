"""听歌制谱后端单元测试（纯标准库，不需要模型）。

运行：
  .venv\\Scripts\\python.exe -m unittest discover -s tests/audio -p "test_*.py"
"""

from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import audio_score  # noqa: E402


class MockMidiTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="pujian-audio-test-")
        self.tmp = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def test_mock_midi_is_valid_and_has_two_musical_tracks(self):
        path = self.tmp / "mock.mid"
        audio_score.make_mock_midi(path)
        audio_score.validate_midi(path)
        analysis = audio_score.read_midi_analysis(path)
        self.assertEqual(analysis["division"], 480)
        self.assertTrue(analysis["tempos"], "应写入速度事件")
        self.assertAlmostEqual(analysis["tempos"][0]["bpm"], 120.0, places=2)
        musical = [track for track in analysis["tracks"] if track["notes"]]
        self.assertEqual(len(musical), 2, "mock 应有人声 + 钢琴两条有音符的轨")
        self.assertEqual(sum(len(track["notes"]) for track in musical), 25)

    def test_tick_to_seconds_uses_tempo_map(self):
        path = self.tmp / "mock.mid"
        audio_score.make_mock_midi(path)
        analysis = audio_score.read_midi_analysis(path)
        # 480 division、120 BPM：480 tick = 1 拍 = 0.5 秒
        self.assertAlmostEqual(
            audio_score.tick_to_seconds(analysis["division"], analysis["tempos"], 480), 0.5, places=6)

    def test_transcribe_mock_writes_report(self):
        old = os.environ.get("PUJIAN_AUDIO_ENGINE")
        os.environ["PUJIAN_AUDIO_ENGINE"] = "mock"
        try:
            job = self.tmp / "job"
            job.mkdir()
            audio = job / "input.wav"
            audio.write_bytes(b"not used by mock")
            report = audio_score.transcribe(job, audio, {"title": "测试", "model": "small"})
            self.assertTrue((job / "score.mid").is_file())
            self.assertTrue((job / "report.json").is_file())
            self.assertEqual(report["engine"], "mock")
            self.assertEqual(report["input"]["filename"], "测试")
            self.assertGreater(report["outputs"]["noteCount"], 0)
            self.assertTrue(report["warnings"], "必须提示 AI 初稿需要校对")
        finally:
            if old is None:
                os.environ.pop("PUJIAN_AUDIO_ENGINE", None)
            else:
                os.environ["PUJIAN_AUDIO_ENGINE"] = old

    def test_cancel_stops_before_any_work(self):
        job = self.tmp / "job"
        job.mkdir()
        audio = job / "input.wav"
        audio.write_bytes(b"x")
        with self.assertRaises(audio_score.AudioCancelled):
            audio_score.transcribe(job, audio, {"should_cancel": lambda: True})

    def test_rewrite_track_names_round_trip(self):
        path = self.tmp / "names.mid"
        audio_score.make_mock_midi(path)
        audio_score.rewrite_track_names(path, {"人声": "VOICE", "钢琴": "PIANO"})
        names = [track["name"] for track in audio_score.read_tracks(path)]
        self.assertIn("VOICE", names)
        self.assertIn("PIANO", names)
        audio_score.rewrite_track_names(path, {"voice": "人声", "piano": "钢琴"})
        names = [track["name"] for track in audio_score.read_tracks(path)]
        self.assertIn("人声", names)
        self.assertIn("钢琴", names)

    def test_validate_rejects_non_midi(self):
        path = self.tmp / "bad.mid"
        path.write_bytes(b"not a midi file at all")
        with self.assertRaises(audio_score.AudioEngineError):
            audio_score.validate_midi(path)

    @unittest.skipUnless(audio_score.find_ffmpeg(), "需要本机 ffmpeg")
    def test_normalize_wav_to_different_name(self):
        """上传 wav 时输出必须换名：同名会被 ffmpeg 拒绝（实测踩过）。"""
        import math
        import struct
        import wave

        source = self.tmp / "input.wav"
        with wave.open(str(source), "wb") as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(8000)
            handle.writeframes(b"".join(
                struct.pack("<h", int(8000 * math.sin(2 * math.pi * 440 * index / 8000)))
                for index in range(2000)
            ))
        target = self.tmp / "normalized.wav"
        duration = audio_score.normalize_audio(audio_score.find_ffmpeg(), source, target)
        self.assertTrue(target.is_file())
        self.assertGreater(duration, 0.1)


class ProbeTest(unittest.TestCase):
    def test_mock_engine_probe(self):
        old = os.environ.get("PUJIAN_AUDIO_ENGINE")
        os.environ["PUJIAN_AUDIO_ENGINE"] = "mock"
        try:
            status = audio_score.probe_engine(force=True)
            self.assertTrue(status["available"])
            self.assertEqual(status["engine"], "mock")
            self.assertTrue(status["ffmpegAvailable"])
        finally:
            if old is None:
                os.environ.pop("PUJIAN_AUDIO_ENGINE", None)
            else:
                os.environ["PUJIAN_AUDIO_ENGINE"] = old

    def test_external_engine_without_command_is_unavailable(self):
        old_engine = os.environ.get("PUJIAN_AUDIO_ENGINE")
        old_cmd = os.environ.get("PUJIAN_AUDIO_EXTERNAL_CMD")
        os.environ["PUJIAN_AUDIO_ENGINE"] = "external"
        os.environ.pop("PUJIAN_AUDIO_EXTERNAL_CMD", None)
        try:
            status = audio_score.probe_engine(force=True)
            self.assertFalse(status["available"])
            self.assertGreater(len(status["reason"]), 5)
        finally:
            if old_engine is None:
                os.environ.pop("PUJIAN_AUDIO_ENGINE", None)
            else:
                os.environ["PUJIAN_AUDIO_ENGINE"] = old_engine
            if old_cmd is not None:
                os.environ["PUJIAN_AUDIO_EXTERNAL_CMD"] = old_cmd


if __name__ == "__main__":
    unittest.main()
