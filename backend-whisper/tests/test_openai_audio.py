"""Whisper-compatible multipart uploads against the same app as the native endpoints."""

import json
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import main, openai_audio, transcribe
from app.whisper_engine import faster_whisper_transcribe_kwargs

TRANSCRIBE, TRANSLATE = openai_audio.AUDIO_ROUTES
FILE = {"file": ("clip.wav", b"test audio", "audio/wav")}
TEXT = "Test transcription second line"


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setenv("SUBSMELT_WHISPER_TOKEN", "local-test")
    monkeypatch.setenv("SUBSMELT_WHISPER_OPENAI_MODEL", "")
    monkeypatch.setenv("SUBSMELT_WHISPER_MAX_BEAM_SIZE", "3")
    monkeypatch.setattr(main, "USE_FAKE_TRANSCRIBE", True)
    monkeypatch.setattr(main, "assert_model_downloaded", lambda model: None)
    monkeypatch.setattr(main, "available_ram_mb", lambda: 64000)
    monkeypatch.setattr(main, "disk_free_mb", lambda path: 64000)
    monkeypatch.setattr(main, "ffmpeg_available", lambda: True)
    monkeypatch.setattr(openai_audio, "has_cuda", lambda: False)
    monkeypatch.setattr(openai_audio, "is_model_downloaded", lambda model: model in ("tiny", "small"))
    with TestClient(main.app, headers={"Authorization": "Bearer local-test"}) as session:
        yield session


def post(client, route=TRANSCRIBE, **fields):
    return client.post(route, files=FILE, data={"model": "whisper-1", **fields})


def test_mounted_api_respects_the_shared_transcription_limit(client, monkeypatch):
    host = FastAPI()
    host.mount("/speech", main.app)
    monkeypatch.setenv("SUBSMELT_WHISPER_MAX_ACTIVE_TRANSCRIPTIONS", "1")
    held = main.admission.acquire(1)
    assert held
    try:
        with TestClient(host, headers={"Authorization": "Bearer local-test"}) as mounted:
            result = post(mounted, f"/speech{TRANSCRIBE}")
            assert result.status_code == 503 and result.json()["error"]["code"] == "backend_busy"
    finally:
        held.release()


def test_model_list_and_configured_alias(client, monkeypatch):
    def models():
        result = client.get("/v1/models").json()
        assert result["object"] == "list"
        assert all(set(item) == {"object", "id", "created", "owned_by"} for item in result["data"])
        return [item["id"] for item in result["data"]]

    assert models() == ["whisper-1", "tiny", "small"]
    assert openai_audio._alias_target() == "small"
    monkeypatch.setattr(openai_audio, "is_model_downloaded", lambda model: model == "tiny")
    assert openai_audio._alias_target() == "tiny"
    monkeypatch.setenv("SUBSMELT_WHISPER_OPENAI_MODEL", "medium")
    assert models() == ["tiny"]

    def missing(model):
        raise main.ModelNotDownloadedError(model)

    monkeypatch.setattr(main, "assert_model_downloaded", missing)
    result = post(client, stream="true")
    assert result.status_code == 409
    assert "medium" in result.json()["error"]["message"]
    monkeypatch.setenv("SUBSMELT_WHISPER_OPENAI_MODEL", "/local/model")
    with pytest.raises(ValueError, match="OPENAI_MODEL"):
        with TestClient(main.app):
            pass


def test_json_and_rendered_formats(client):
    assert post(client).json() == {"text": TEXT}
    assert post(client, TRANSLATE, model="tiny").json() == {"text": TEXT}
    for fmt, media_type, content in (
        ("text", "text/plain", "Test transcription\nsecond line"),
        ("srt", "application/x-subrip", "00:00:00,000 --> 00:00:00,750"),
        ("vtt", "text/vtt", "WEBVTT"),
    ):
        response = post(client, response_format=fmt)
        assert response.headers["content-type"].startswith(media_type)
        assert content in response.text


def test_verbose_metrics_and_words_survive_cached_replay_and_translation_is_separate(client, monkeypatch, tmp_path):
    calls = []

    def recognize(request, *_):
        calls.append(faster_whisper_transcribe_kwargs(request))
        word = SimpleNamespace(start=0.25, end=1.5, word=" Hello")
        raw = [
            SimpleNamespace(
                start=0.0,
                end=1.5,
                text=" Hello",
                words=[word],
                seek=0,
                tokens=[1, 2],
                temperature=0.2,
                avg_logprob=-0.1,
                compression_ratio=1.2,
                no_speech_prob=0.03,
            ),
            SimpleNamespace(start=0.5, end=0.7, text="<i> </i>"),
            SimpleNamespace(start=1.0, end=2.0, text="past duration"),
        ]
        yield {"type": "progress", "pct": 100}
        return raw, SimpleNamespace(language="fr", duration=1.0, raw_segments=raw)

    monkeypatch.setattr(main, "USE_FAKE_TRANSCRIBE", False)
    monkeypatch.setenv("SUBSMELT_WHISPER_CHECKPOINTS", "1")
    monkeypatch.setenv("SUBSMELT_WHISPER_CHECKPOINT_DIR", str(tmp_path))
    monkeypatch.setattr(transcribe, "extract_audio", lambda path, *_args, **_kwargs: path)
    monkeypatch.setattr(transcribe, "model_revision", lambda model: (model,))
    monkeypatch.setitem(transcribe.ENGINE_RUNNERS, "whisper", recognize)
    fields = {
        "response_format": "verbose_json",
        "timestamp_granularities[]": ["word", "segment"],
        "prompt": "Text",
        "temperature": "0.2",
        "language": "fr",
    }
    result = post(client, **fields).json()
    assert result["text"] == "Hello"
    assert result["language"] == "fr"
    assert result["duration"] == 1
    assert result["words"] == [{"word": "Hello", "start": 0.25, "end": 1}]
    assert result["segments"] == [
        {
            "id": 0,
            "text": "Hello",
            "start": 0.25,
            "end": 1,
            "seek": 0,
            "tokens": [1, 2],
            "temperature": 0.2,
            "avg_logprob": -0.1,
            "compression_ratio": 1.2,
            "no_speech_prob": 0.03,
        }
    ]
    assert result == post(client, **fields).json()
    assert len(calls) == 1
    assert calls[0]["initial_prompt"] == "Text" and calls[0]["temperature"] == 0.2
    assert calls[0]["beam_size"] == 3 and "task" not in calls[0]
    translated = post(client, TRANSLATE, **fields).json()
    assert translated["language"] == "english" and translated["task"] == "translate"
    assert calls == [calls[0], {**calls[0], "task": "translate"}]
    post(client, beam="2", temperature="0")
    assert calls[-1]["beam_size"] == 2 and "temperature" not in calls[-1]


@pytest.mark.parametrize("route", openai_audio.AUDIO_ROUTES)
def test_streamed_deltas_and_final_text(client, route):
    result = post(client, route, stream="true")
    assert result.headers["content-type"].startswith("text/event-stream")
    assert result.headers["x-accel-buffering"] == "no"
    frames = [line[6:] for line in result.iter_lines() if line.startswith("data: ")]
    assert frames.pop() == "[DONE]"
    assert [json.loads(frame) for frame in frames] == [
        {"type": "transcript.text.delta", "delta": "Test transcription"},
        {"type": "transcript.text.delta", "delta": " second line"},
        {"type": "transcript.text.done", "text": TEXT},
    ]


def test_failures_do_not_disclose_engine_details(client, monkeypatch):
    def fail(*args):
        raise RuntimeError("private path")

    def fail_stream(*args):
        yield {"type": "progress", "pct": 30}
        fail()

    monkeypatch.setattr(main, "fake_transcribe_for_tests", fail)
    monkeypatch.setattr(main, "fake_transcribe_streaming_for_tests", fail_stream)
    result = post(client)
    assert result.status_code == 500 and result.json()["error"]["code"] == "transcription_failed"
    stream = post(client, stream="true")
    assert '"error":' in stream.text and "transcript.text.done" not in stream.text
    assert "private path" not in result.text + stream.text


@pytest.mark.parametrize(
    "fields",
    [
        {"model": "/private/path"},
        {"model": "gpt-4o-transcribe"},
        {"response_format": "mp3"},
        {"timestamp_granularities[]": "word"},
        {"timestamp_granularities[]": "day", "response_format": "verbose_json"},
        {"temperature": "1.1"},
        {"temperature": "nan"},
        {"beam": "4"},
        {"beam": "0"},
        {"beam": "1.5"},
        {"language": "not a language"},
        {"stream": "true", "response_format": "srt"},
        {"device": "cpu"},
        {"allow_unsafe": "true"},
        {"input_path": "/private/path"},
        {"model": ["small", "tiny"]},
    ],
)
def test_reject_invalid_and_unsafe_options(client, fields):
    result = post(client, **fields)
    assert result.status_code == 400
    assert result.json()["error"]["type"] == "invalid_request_error"
    assert "/private/path" not in result.text


def test_required_fields_and_unsupported_translations(client):
    assert client.post(TRANSCRIBE, files=FILE).status_code == 400
    assert client.post(TRANSCRIBE, data={"model": "tiny"}).status_code == 400
    empty = client.post(TRANSCRIBE, files={"file": ("clip.wav", b"")}, data={"model": "tiny"})
    assert empty.status_code == 400 and empty.json()["error"]["param"] == "file"
    for model in ("distil-large-v3", "large-v3-turbo", "whispercpp-large-v3-turbo", "nemotron-3.5-asr"):
        response = post(client, TRANSLATE, model=model)
        assert response.status_code == 400 and response.json()["error"]["param"] == "model"
