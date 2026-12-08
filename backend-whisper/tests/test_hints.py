"""Hints on the upload routes. The initial prompt reaches the recognizer as
sent, once cleaned. Spelling hints (hotwords) are accepted and ignored, since
they cost fast speech whole windows. Nothing in either field fails a
transcription."""

import io
import json
import os
import unittest
from contextlib import contextmanager
from unittest import mock

from fastapi.testclient import TestClient
from pydantic import ValidationError

import app.main as main_module
from app import whisper_engine
from app.schemas import AdvancedSttOptions


class FakeModel:
    def __init__(self):
        self.calls = []

    def transcribe(self, audio, **kwargs):
        self.calls.append(kwargs)
        return iter(()), type("Info", (), {"language": "en", "duration": 1.0})()


class PromptCleaningTests(unittest.TestCase):
    def test_control_characters_never_reach_the_recognizer(self):
        options = AdvancedSttOptions(initial_prompt="Names:\x00Serenity,\x1bAnKor.\x7f")
        self.assertEqual(options.initial_prompt, "Names: Serenity, AnKor. ")

    def test_whitespace_reaches_the_recognizer_as_sent(self):
        prompt = "  Names:\tSerenity,\r\n AnKor.\u00a0Talk\u3000here  "
        self.assertEqual(AdvancedSttOptions(initial_prompt=prompt).initial_prompt, prompt)

    def test_lone_surrogates_are_dropped(self):
        self.assertEqual(AdvancedSttOptions(initial_prompt="Talk\udc80 about \ud800").initial_prompt, "Talk about ")

    def test_a_prompt_of_the_wrong_type_is_refused(self):
        with self.assertRaises(ValidationError):
            AdvancedSttOptions(initial_prompt=["x"])

    def test_hotwords_of_any_shape_are_ignored(self):
        for hotwords in ("Serenity", [42], ["Serenity", "AnKor"]):
            with self.subTest(hotwords=hotwords):
                self.assertFalse(hasattr(AdvancedSttOptions(hotwords=hotwords), "hotwords"))


class FasterWhisperHintTests(unittest.TestCase):
    def _recognize(self, advanced_options):
        model = FakeModel()

        @contextmanager
        def fake_lease(name, device, compute_type):
            yield model

        request = main_module.TranscribeRequest(input_path="x", advanced_options=advanced_options)
        with mock.patch.object(whisper_engine, "lease", fake_lease):
            runner = whisper_engine.run_raw(request, "clip.wav", None, 1.0)
            for _ in runner:
                pass
        return model.calls[0]

    def test_hotwords_never_reach_faster_whisper(self):
        kwargs = self._recognize({"initial_prompt": "A talk about Serenity.", "hotwords": ["Serenity", "AnKor"]})
        self.assertEqual(kwargs["initial_prompt"], "A talk about Serenity.")
        self.assertNotIn("hotwords", kwargs)
        self.assertNotIn("initial_prompt", self._recognize({"hotwords": ["AnKor"]}))

    def test_a_long_prompt_reaches_faster_whisper_whole(self):
        prompt = " ".join(f"w{index}" for index in range(2000))
        self.assertEqual(self._recognize({"initial_prompt": prompt})["initial_prompt"], prompt)


class HintUploadTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main_module.app)
        self.env = mock.patch.dict(os.environ, {"SUBSMELT_WHISPER_TOKEN": "", "SUBSMELT_WHISPER_TOKEN_FILE": ""})
        self.env.start()
        self.addCleanup(self.env.stop)

    def _upload(self, route: str, advanced_options: dict):
        seen = []

        def recognize(request, audio_path, is_cancelled, interval):
            seen.append(request.advanced_options)
            yield {"type": "progress", "pct": 100}
            return [], type("Info", (), {"language": "en", "duration": 1.0})()

        body = {"model": "small", "language": "en", "advanced_options": advanced_options}
        with (
            mock.patch.object(main_module, "available_ram_mb", return_value=64000),
            mock.patch.object(main_module, "ffmpeg_available", return_value=True),
            mock.patch.object(main_module, "assert_model_downloaded", return_value=None),
            mock.patch.dict("app.transcribe.ENGINE_RUNNERS", {"whisper": recognize}),
            mock.patch("app.transcribe.extract_audio", lambda source, target, **_: source),
            mock.patch.dict(os.environ, {"SUBSMELT_WHISPER_CHECKPOINTS": "0"}),
        ):
            response = self.client.post(
                route,
                files={"file": ("clip.wav", io.BytesIO(b"audio"), "audio/wav")},
                data={"request": json.dumps(body)},
            )
        return response, seen

    def test_both_upload_routes_pass_the_prompt_to_the_recognizer(self):
        hints = {"initial_prompt": "Names: Serenity.", "hotwords": ["Serenity", "AnKor"]}
        for route in ("/transcribe/upload", "/transcribe/upload/stream"):
            with self.subTest(route=route):
                response, seen = self._upload(route, hints)
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual([options.initial_prompt for options in seen], ["Names: Serenity."])

    def test_many_hints_and_a_long_saved_prompt_are_accepted_not_refused(self):
        hints = {
            "initial_prompt": "Serenity AnKor review. " * 300,
            "hotwords": [f"term {index}" for index in range(200)],
        }
        response, _ = self._upload("/transcribe/upload/stream", hints)
        self.assertEqual(response.status_code, 200, response.text)

    def test_a_lone_surrogate_in_the_hints_is_accepted_not_a_server_error(self):
        hints = {"initial_prompt": "Talk \ud800", "hotwords": ["Seren\udc80ity"]}
        for route in ("/transcribe/upload", "/transcribe/upload/stream"):
            with self.subTest(route=route):
                response, seen = self._upload(route, hints)
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(seen[0].initial_prompt, "Talk ")


if __name__ == "__main__":
    unittest.main()
