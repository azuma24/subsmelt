"""The whisper.cpp engine runner: ``whisper-cli`` as one child process per
transcription. Progress arrives on stderr, provisional cues on stdout, and
the finished transcript as one JSON document beside a ``-of`` prefix."""

from __future__ import annotations

import codecs
import json
import math
import re
import select
import subprocess
import tempfile
import wave
from collections.abc import Callable, Generator, Iterator
from pathlib import Path
from types import SimpleNamespace

from .engine import TranscriptionCancelled, progress_event, segment_event
from .limits import cpu_threads
from .model_loader import lease
from .nemotron_languages import normalize_language
from .schemas import TranscribeRequest
from .segments import has_wide_chars, snap_start_to_words
from .whispercpp_runtime import WhisperCppHandle
from .word_timing import Word

POLL_S = 0.2
_PROGRESS = re.compile(r"progress\s*=\s*(\d+(?:\.\d+)?)\s*%")
_CLOCK = r"(\d{2,}:[0-5]\d:[0-5]\d\.\d{3})"
_PREVIEW = re.compile(rf"^\[{_CLOCK} --> {_CLOCK}\]\s*(.*)$")


def wav_duration(path: Path) -> float:
    with wave.open(str(path), "rb") as wav:
        return wav.getnframes() / wav.getframerate()


def _command(
    handle: WhisperCppHandle, wav: Path, language: str, out_prefix: Path, request: TranscribeRequest
) -> list[str]:
    command = [
        str(handle.binary),
        "-m",
        str(handle.weights),
        "-f",
        str(wav),
        "-l",
        language,
        "-bs",
        str(request.effective_beam_size),
        "-ojf",
        "-pp",
        "-of",
        str(out_prefix),
    ]
    threads = cpu_threads()
    if threads is not None:
        command += ["-t", str(threads)]
    options = request.advanced_options
    if options and options.initial_prompt:
        command += ["--prompt", options.initial_prompt]
    return command


def _seconds(clock: str) -> float:
    hours, minutes, seconds = clock.split(":")
    return float(hours) * 3600 + int(minutes) * 60 + float(seconds)


def _cli_lines(proc: subprocess.Popen, is_cancelled: Callable[[], bool] | None) -> Iterator[tuple[bool, str]]:
    """Drain both pipes without blocking cancellation on partial lines."""
    pending = {proc.stdout: b"", proc.stderr: b""}
    while pending:
        ready, _, _ = select.select(list(pending), [], [], POLL_S)
        if is_cancelled is not None and is_cancelled():
            raise TranscriptionCancelled("Transcription cancelled by client")
        for pipe in ready:
            chunk = pipe.read1(8192)
            lines = (pending.pop(pipe) + chunk).split(b"\n")
            if chunk:
                pending[pipe] = lines.pop()
            for raw in lines:
                if raw:
                    yield pipe is proc.stderr, raw.decode("utf-8", errors="replace").strip()


def _stream_cli(
    command: list[str], duration: float, is_cancelled: Callable[[], bool] | None, min_progress_interval: float
) -> Generator[dict, None, bool]:
    """Read progress from stderr and timed text from stdout. Never log speech."""
    last = -min_progress_interval
    previewed = False
    stderr = ""
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
        try:
            for is_stderr, line in _cli_lines(proc, is_cancelled):
                if is_stderr:
                    stderr = (stderr + line + "\n")[-500:]
                    if match := _PROGRESS.search(line):
                        seconds = float(match[1]) / 100.0 * duration
                        if seconds - last >= min_progress_interval:
                            last = seconds
                            yield progress_event(seconds, duration)
                elif match := _PREVIEW.match(line):
                    cue = SimpleNamespace(start=_seconds(match[1]), end=_seconds(match[2]), text=match[3])
                    if preview := segment_event(cue, duration):
                        previewed = True
                        yield preview
            if proc.wait() != 0:
                raise RuntimeError(f"whisper-cli exited with code {proc.returncode}: {stderr.strip()}")
        finally:
            # A disconnected reader may close the generator at any yield.
            if proc.poll() is None:
                proc.kill()
    return previewed


def _token_words(tokens: list, text: str) -> tuple[Word, ...]:
    """Join Latin subword tokens and retain boundaries for unspaced wide text."""
    if not isinstance(tokens, list):
        return ()
    words: list[Word] = []
    # whisper-cli writes token bytes directly. One UTF-8 code point can start
    # in one JSON string and finish in the next.
    decoder = codecs.getincrementaldecoder("utf-8")()
    pending_start = None
    last_start = 0
    try:
        for token in tokens:
            raw = token.get("text", "")
            if not raw or raw.startswith("[_"):
                continue
            offsets = token.get("offsets") or {}
            start, end = offsets.get("from"), offsets.get("to")
            if not (
                isinstance(start, (int, float))
                and isinstance(end, (int, float))
                and math.isfinite(start)
                and math.isfinite(end)
                and last_start <= start <= end
            ):
                return ()
            last_start = start
            start, end = start / 1000.0, end / 1000.0
            part = decoder.decode(raw.encode("utf-8", errors="surrogateescape"))
            part_start = start if pending_start is None else pending_start
            pending_start = (start if part else part_start) if decoder.getstate()[0] else None
            if not part:
                continue
            if (
                words
                and not words[-1].text[-1].isspace()
                and not part[0].isspace()
                and not has_wide_chars(words[-1].text[-1] + part[0])
            ):
                previous = words[-1]
                words[-1] = Word(previous.text + part, previous.start, max(previous.end, end))
            else:
                words.append(Word(part, part_start, end))
        decoder.decode(b"", final=True)
    except (AttributeError, UnicodeError):
        return ()
    if "".join(word.text for word in words).strip() != text.strip():
        return ()
    words = [word for word in words if word.text.strip()]
    return tuple(words) if any(word.end > word.start for word in words) else ()


def _segments_from(data: dict, *, with_words: bool) -> list:
    segments = []
    for item in data.get("transcription") or []:
        # Invalid UTF-8 within the segment text itself still has a displayable
        # fallback, even when its token strings could not be recovered.
        text = item.get("text", "").encode("utf-8", errors="surrogateescape").decode("utf-8", errors="replace")
        start, end = item["offsets"]["from"] / 1000.0, item["offsets"]["to"] / 1000.0
        words = _token_words(item.get("tokens") or [], text) if with_words else ()
        if any(word.start < start or word.end > end for word in words):
            words = ()
        segments.append(SimpleNamespace(start=start, end=end, text=text, words=words))
    return segments


def run_raw(
    request: TranscribeRequest,
    audio_path: Path,
    is_cancelled: Callable[[], bool] | None,
    min_progress_interval: float,
) -> Generator[dict, None, tuple[list, object]]:
    """Engine runner for the ``whispercpp`` models."""
    language = normalize_language(request.language) or "auto"
    duration = wav_duration(audio_path)
    with lease(request.model, "", "") as handle:
        with tempfile.TemporaryDirectory(prefix="subsmelt-whispercpp-") as tmp:
            out_prefix = Path(tmp) / "out"
            command = _command(handle, audio_path, language, out_prefix, request)
            previewed = yield from _stream_cli(command, duration, is_cancelled, min_progress_interval)
            try:
                data = json.loads(Path(f"{out_prefix}.json").read_text(encoding="utf-8", errors="surrogateescape"))
            except (OSError, ValueError):
                raise RuntimeError("whisper-cli exited without a JSON result") from None
    result = data.get("result") or {}
    raw_segments = _segments_from(data, with_words=True)
    if not previewed:
        for segment in raw_segments:
            if preview := segment_event(segment, duration):
                yield preview
    return raw_segments, SimpleNamespace(language=result.get("language"), duration=duration, raw_segments=raw_segments)


def segments_for_request(raw_segments: list, request: TranscribeRequest) -> list:
    options = request.advanced_options
    explicit_word_timestamps = options.word_timestamps if options else None
    if explicit_word_timestamps is True:
        return [snap_start_to_words(segment) for segment in raw_segments]
    quality = request.subtitle_quality
    if explicit_word_timestamps is None and quality is not None and (quality.max_subtitle_duration or 0) > 0:
        return raw_segments
    return [
        SimpleNamespace(start=segment.start, end=segment.end, text=segment.text, words=()) for segment in raw_segments
    ]


def run(
    request: TranscribeRequest,
    audio_path: Path,
    is_cancelled: Callable[[], bool] | None,
    min_progress_interval: float,
) -> Generator[dict, None, tuple[list, object]]:
    """Decode audio and return the engine's rendered cue inputs."""
    segments, info = yield from run_raw(request, audio_path, is_cancelled, min_progress_interval)
    return segments_for_request(segments, request), info
