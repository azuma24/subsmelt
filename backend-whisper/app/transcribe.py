"""The transcription pipeline: extract audio, run the model's engine, render
subtitles. Engines plug in through :data:`ENGINE_RUNNERS`."""

from __future__ import annotations

import logging
import shutil
import tempfile
import time
from collections.abc import Callable, Generator, Iterator
from pathlib import Path
from types import SimpleNamespace

from . import nemotron, whisper_engine, whispercpp
from .audio import extract_audio, ffmpeg_binary
from .catalog import descriptor_for
from .chinese_script import convert_segments, is_chinese
from .engine import EngineRunner, LanguageNotSupportedError, TranscriptionCancelled, progress_event, segment_event
from .formatters import write_transcript
from .model_loader import file_revision, model_revision
from .nemotron_languages import fold_iso3, normalize_language
from .schemas import OpenAIRequest, TranscribeRequest
from .segments import clamp_to_duration, postprocess_segments, snap_start_to_words
from .transcript_checkpoint import (
    RawTranscript,
    checkpoint_directory,
    checkpoint_key,
    content_digest,
    read_checkpoint,
    recognizer_engine,
    write_checkpoint,
)

log = logging.getLogger(__name__)

ENGINE_RUNNERS: dict[str, EngineRunner] = {
    "whisper": whisper_engine.run_raw,
    "whispercpp": whispercpp.run_raw,
    "nemotron": nemotron.run_raw,
}


def engine_runner(model: str) -> EngineRunner:
    """The runner for a model id; unknown ids and local paths are Whisper."""
    descriptor = descriptor_for(model)
    return ENGINE_RUNNERS[descriptor.engine if descriptor else "whisper"]


def assert_language_supported(request: TranscribeRequest) -> None:
    lang = normalize_language((request.language or "auto").strip())
    descriptor = descriptor_for(request.model)
    if lang in ("", "auto") or descriptor is None or descriptor.accepts_language(lang):
        return
    raise LanguageNotSupportedError(
        request.model,
        request.language,
        f"Model {request.model!r} does not support language {request.language!r}. Use large-v3 or large-v3-turbo.",
    )


def apply_subtitle_quality(segments: list, request: TranscribeRequest, *, audio_duration: float | None = None) -> list:
    """Split cues longer than the request's max duration.

    Line-wrapping (max_line_length) is applied afterwards by the formatters. With
    no duration limit, the original segments are returned unchanged.
    """
    quality = request.subtitle_quality
    if not quality or not quality.max_subtitle_duration:
        return segments
    return postprocess_segments(
        segments,
        max_subtitle_duration=quality.max_subtitle_duration,
        audio_duration=audio_duration,
    )


def _finalize(segments: list, info: object, request: TranscribeRequest) -> dict:
    """Render the subtitle and build the result payload."""
    # Speech models invent tail text on trailing silence, and their timestamps
    # are estimates that can run past the file. The decoded audio duration is
    # the authority: clamp every cue to it before a split can inherit the
    # out-of-range clock.
    duration = getattr(info, "duration", None)
    if duration:
        segments = clamp_to_duration(segments, duration)
    processed = apply_subtitle_quality(segments, request, audio_duration=duration)
    # A direct API call may carry an ISO-639-2 code ("kor"); the file suffix
    # and the reported language both use the short code ("ko").
    language = fold_iso3(request.language or "auto")
    detected = getattr(info, "language", None)
    chinese_script = _chinese_script_for(request, language, detected)
    if chinese_script:
        processed = convert_segments(processed, chinese_script)
    # Never report the literal "auto" — if detection produced nothing, return the
    # explicit language (when given) or None, not the sentinel.
    language = (
        fold_iso3(detected) if detected and detected != "auto" else (None if language in ("", "auto") else language)
    )
    if isinstance(request, OpenAIRequest):
        if request.response_format == "verbose_json":
            # Snapping and clamping can replace a raw cue, losing decoder measurements.
            return {
                "raw_segments": getattr(info, "raw_segments", processed),
                "duration": duration,
                "language": language,
            }
        processed = [cue for cue in processed if segment_event(cue, duration)]
    count, content = _render(processed, request)
    return {
        "ok": True,
        "content": content,
        "language": language,
        "segments": count,
        "duration_seconds": getattr(info, "duration", None),
        "chinese_script": chinese_script,
    }


def _chinese_script_for(request: TranscribeRequest, language: str, detected: str | None) -> str | None:
    """The script to convert to: the request's preference, when the requested
    language (or, on auto, the detected one) is Chinese."""
    transcript_language = detected if language in ("", "auto") else language
    return request.chinese_script if is_chinese(transcript_language) else None


def _render(processed: list, request: TranscribeRequest) -> tuple[int, str]:
    """Render the subtitle to a string; returns (cue count, content)."""
    if not any((getattr(segment, "text", "") or "").strip() for segment in processed):
        return 0, ""
    max_line_length = request.subtitle_quality.max_line_length if request.subtitle_quality else None
    with tempfile.TemporaryDirectory(prefix="subsmelt-whisper-out-") as out_tmp:
        out_path = Path(out_tmp) / f"transcript.{request.output_format}"
        count = write_transcript(processed, out_path, request.output_format, max_line_length=max_line_length)
        return count, out_path.read_text(encoding="utf-8")


def _raise_if_cancelled(is_cancelled: Callable[[], bool] | None) -> None:
    if is_cancelled is not None and is_cancelled():
        raise TranscriptionCancelled("Transcription cancelled by client")


def elapsed_ms(start: float) -> int:
    return round((time.monotonic() - start) * 1000)


def _timing(timings: dict, checkpoint_hit: bool) -> dict:
    return {"type": "timing", "timings_ms": dict(timings), "checkpoint_hit": checkpoint_hit}


def _input_revision(input_path: Path) -> tuple | None:
    try:
        return file_revision(input_path)
    except OSError:
        return None


def _extract(input_path: Path, tmp: str, request: TranscribeRequest, is_cancelled: Callable[[], bool] | None) -> Path:
    selection = {"stream_index": request.audio_stream_index} if request.audio_stream_index is not None else {}
    return extract_audio(input_path, Path(tmp) / "audio.wav", is_cancelled=is_cancelled, **selection)


def _segments_for_request(segments: list, info: object, request: TranscribeRequest, engine: str) -> list:
    raw_words = getattr(info, "raw_words", None)
    if engine == "nemotron" and raw_words is not None:
        words = [word for word in raw_words if word.start is not None and word.end is not None]
        return nemotron.words_to_segments(words, request.subtitle_quality)
    raw_segments = getattr(info, "raw_segments", None)
    if raw_segments is None:
        return segments
    if engine == "whispercpp":
        return whispercpp.segments_for_request(raw_segments, request)
    return [snap_start_to_words(segment) for segment in raw_segments]


def run_transcription_streaming(
    request: TranscribeRequest,
    input_path: Path,
    is_cancelled: Callable[[], bool] | None = None,
    min_progress_interval: float = 1.0,
    *,
    input_digest: str | None = None,
    initial_timings: dict[str, int] | None = None,
) -> Generator[dict, None, dict]:
    """Checkpoint recognition before subtitle processing."""
    assert_language_supported(request)
    _raise_if_cancelled(is_cancelled)
    runner = engine_runner(request.model)
    timings = dict(initial_timings or {})
    checkpoint_hit = False
    directory = checkpoint_directory()
    revision = _input_revision(input_path)
    identity = model_revision(request.model) if directory is not None and revision is not None else None
    engine = recognizer_engine(request)
    key = None
    checkpoint = None
    if identity is not None:
        started = time.monotonic()
        try:
            binary = shutil.which(ffmpeg_binary())
            extractor = file_revision(Path(binary)) if binary else None
            input_identity = input_digest or content_digest(input_path, is_cancelled)
            key = checkpoint_key(request, engine, input_identity, identity, extractor)
            if not request.force_recognition:
                checkpoint = read_checkpoint(directory, key, engine)
                if _input_revision(input_path) != revision or model_revision(request.model) != identity:
                    checkpoint = None
                    key = None
        except (OSError, ValueError):
            key = None
        timings["checkpoint"] = elapsed_ms(started)
    checkpoint_hit = checkpoint is not None
    yield _timing(timings, checkpoint_hit)
    active = None
    started = time.monotonic()
    try:
        with tempfile.TemporaryDirectory(prefix="subsmelt-whisper-") as tmp:
            if checkpoint is None:
                active, started = "audioExtract", time.monotonic()
                audio_path = _extract(input_path, tmp, request, is_cancelled)
                timings[active] = elapsed_ms(started)
                yield _timing(timings, checkpoint_hit)
                active, started = "asr", time.monotonic()
                segments, info = yield from runner(request, audio_path, is_cancelled, min_progress_interval)
                timings[active] = elapsed_ms(started)
                load_ms = getattr(info, "model_load_ms", None)
                if load_ms is not None:
                    timings["modelLoad"] = min(timings[active], load_ms)
                    timings[active] -= timings["modelLoad"]
                active = None
                # Preserve completed recognition even when the caller disconnects
                # before render, but never record a changing source.
                if key and _input_revision(input_path) == revision and model_revision(request.model) == identity:
                    cache_started = time.monotonic()
                    try:
                        write_checkpoint(directory, RawTranscript.from_output(key, engine, segments, info))
                    except ValueError:
                        log.warning("Recognizer output could not be checkpointed", exc_info=True)
                    timings["checkpoint"] += elapsed_ms(cache_started)
                yield _timing(timings, checkpoint_hit)
            else:
                segments, info = checkpoint.output()
            active, started = "render", time.monotonic()
            segments = _segments_for_request(segments, info, request, engine)
            if checkpoint_hit:
                for segment in segments:
                    _raise_if_cancelled(is_cancelled)
                    if preview := segment_event(segment, info.duration):
                        yield preview
            _raise_if_cancelled(is_cancelled)
            if revision is not None and _input_revision(input_path) != revision:
                raise RuntimeError("Media file changed during transcription")
            result = _finalize(segments, info, request)
            timings[active] = elapsed_ms(started)
    except Exception:
        if active is not None and active not in timings:
            timings[active] = elapsed_ms(started)
        yield _timing(timings, checkpoint_hit)
        raise
    result.update(timings_ms=timings, checkpoint_hit=checkpoint_hit)
    yield {**result, "type": "result"}
    return result


def run_transcription(
    request: TranscribeRequest,
    input_path: Path,
    *,
    input_digest: str | None = None,
    initial_timings: dict[str, int] | None = None,
) -> dict:
    """Blocking transcription: drains the streaming pipeline, returns its result."""
    events = run_transcription_streaming(
        request,
        input_path,
        input_digest=input_digest,
        initial_timings=initial_timings,
    )
    while True:
        try:
            next(events)
        except StopIteration as done:
            return done.value


_FAKE_SEGMENTS = (
    SimpleNamespace(start=0.0, end=0.75, text="Test transcription"),
    SimpleNamespace(start=0.75, end=1.5, text="second line"),
)


def fake_transcribe_streaming_for_tests(
    input_path: Path,
    request: TranscribeRequest,
    is_cancelled: Callable[[], bool] | None = None,
) -> Iterator[dict]:
    """The pipeline without ffmpeg or a model: canned segments, progress lines,
    then the terminal result, so the NDJSON protocol can be exercised in tests."""
    assert_language_supported(request)
    total_seconds = _FAKE_SEGMENTS[-1].end
    collected: list = []
    for segment in _FAKE_SEGMENTS:
        if is_cancelled is not None and is_cancelled():
            raise TranscriptionCancelled("Transcription cancelled by client")
        collected.append(segment)
        if preview := segment_event(segment, total_seconds):
            yield preview
        yield progress_event(segment.end, total_seconds)
    _raise_if_cancelled(is_cancelled)
    info = SimpleNamespace(language=request.language, duration=total_seconds)
    yield {**_finalize(collected, info, request), "type": "result"}


def fake_transcribe_for_tests(input_path: Path, request: TranscribeRequest) -> dict:
    result = None
    for event in fake_transcribe_streaming_for_tests(input_path, request):
        result = event
    return {key: value for key, value in result.items() if key != "type"}
