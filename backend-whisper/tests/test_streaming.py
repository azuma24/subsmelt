import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

try:
    from app.engine import segment_event
    from app.schemas import TranscribeRequest
    from app.transcribe import (
        TranscriptionCancelled,
        fake_transcribe_streaming_for_tests,
    )
    from app.whisper_engine import _iter_segments_with_progress
except ModuleNotFoundError as exc:  # pragma: no cover - optional deps
    TranscribeRequest = None
    fake_transcribe_streaming_for_tests = None
    TranscriptionCancelled = None
    IMPORT_ERROR = exc
else:
    IMPORT_ERROR = None


@unittest.skipIf(IMPORT_ERROR is not None, f"backend optional dependencies unavailable: {IMPORT_ERROR}")
class StreamingTranscriptionTests(unittest.TestCase):
    def _request(self, tmp: str) -> "TranscribeRequest":
        return TranscribeRequest(input_path=str(Path(tmp) / "clip.mkv"), output_format="srt", language="en")

    def test_previews_are_available_before_the_next_segment_and_independent_of_progress(self):
        raw = [
            SimpleNamespace(start=0.0, end=0.1, text="  first"),
            SimpleNamespace(start=0.1, end=0.2, text="second"),
            SimpleNamespace(start=0.2, end=0.4, text="  "),
        ]
        collected = []
        events = _iter_segments_with_progress(iter(raw), 1.0, collected, self._request("."), None, 1.0)
        self.assertEqual(next(events), {"type": "segment", "start": 0.0, "end": 0.1, "text": "first"})
        self.assertEqual(collected, raw[:1])
        self.assertEqual(next(events)["type"], "progress")
        self.assertEqual(list(events), [{"type": "segment", "start": 0.1, "end": 0.2, "text": "second"}])
        self.assertEqual(collected, raw)
        self.assertEqual(collected[0].text, "  first")

    def test_previews_omit_blank_or_invalid_cues_and_stop_at_the_audio_boundary(self):
        for text in ("", " \n", "<i> \u200b</i>", "&nbsp;&#8205;", None):
            self.assertIsNone(segment_event(SimpleNamespace(start=0, end=1, text=text)))
        for start, end in ((-1, 0.5), (0, 0), (1, 0), (1, 2), (float("nan"), 1), (0, float("inf")), (None, 1)):
            self.assertIsNone(segment_event(SimpleNamespace(start=start, end=end, text="speech"), 1.0))
        self.assertEqual(
            segment_event(SimpleNamespace(start=0.5, end=2.0, text="  中文  "), 1.0),
            {"type": "segment", "start": 0.5, "end": 1.0, "text": "中文"},
        )

    def test_streaming_emits_progress_then_terminal_result(self):
        with tempfile.TemporaryDirectory() as tmp:
            request = self._request(tmp)
            events = list(fake_transcribe_streaming_for_tests(Path(request.input_path), request))

            progress = [e for e in events if e["type"] == "progress"]
            results = [e for e in events if e["type"] == "result"]
            self.assertEqual(
                [e["text"] for e in events if e["type"] == "segment"],
                ["Test transcription", "second line"],
            )
            self.assertEqual(events[-1]["type"], "result")

            self.assertGreaterEqual(len(progress), 1)
            self.assertEqual(len(results), 1)
            # Progress percentages are monotonically non-decreasing and bounded.
            pcts = [e["pct"] for e in progress]
            self.assertEqual(pcts, sorted(pcts))
            for e in progress:
                self.assertGreaterEqual(e["pct"], 0.0)
                self.assertLessEqual(e["pct"], 100.0)
                self.assertIn("processedSeconds", e)
                self.assertIn("totalSeconds", e)

            terminal = results[0]
            self.assertTrue(terminal["ok"])
            self.assertGreaterEqual(terminal["segments"], 1)
            self.assertIn("Test transcription", terminal["content"])

    def test_streaming_cancellation_raises_and_stops_early(self):
        with tempfile.TemporaryDirectory() as tmp:
            request = self._request(tmp)
            gen = fake_transcribe_streaming_for_tests(Path(request.input_path), request, is_cancelled=lambda: True)
            with self.assertRaises(TranscriptionCancelled):
                list(gen)

    def test_three_letter_language_is_reported_by_short_code(self):
        # A direct API call may carry the app's ISO-639-2 code; the reported
        # language uses the short code the app expects.
        with tempfile.TemporaryDirectory() as tmp:
            request = TranscribeRequest(input_path=str(Path(tmp) / "clip.mkv"), output_format="srt", language="kor")
            events = list(fake_transcribe_streaming_for_tests(Path(request.input_path), request))
            terminal = events[-1]
            self.assertEqual(terminal["language"], "ko")


if __name__ == "__main__":
    unittest.main()
