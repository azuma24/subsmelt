"""The faster-whisper engine runner."""

from __future__ import annotations

import math
import time
from collections.abc import Callable, Generator
from pathlib import Path
from types import SimpleNamespace

from .engine import LanguageNotSupportedError, TranscriptionCancelled, progress_event, segment_event
from .gpu import effective_compute_type, effective_device
from .model_loader import CudaOutOfMemoryError, _is_cuda_oom, lease
from .nemotron_languages import normalize_language
from .schemas import OpenAIRequest, TranscribeRequest
from .segments import snap_start_to_words


def faster_whisper_transcribe_kwargs(request: TranscribeRequest) -> dict:
    options = request.advanced_options
    # 3-letter ISO codes a saved setting may carry ("kor") and regional tags
    # ("zh-TW") are folded to the base code faster-whisper's tokenizer accepts.
    language = normalize_language(request.language)
    kwargs = {
        "language": None if language in ("", "auto") else language,
        "vad_filter": request.use_vad,
        "beam_size": request.effective_beam_size,
        # Word timestamps default on: they are what lets cues snap to the
        # moment words are actually spoken — without them the opening segment
        # stretches back to 0:00 over lead-in silence. An explicit advanced
        # option can still turn them off.
        "word_timestamps": options.word_timestamps if options and options.word_timestamps is not None else True,
    }
    if isinstance(request, OpenAIRequest):
        if request.task == "translate":
            kwargs["task"] = "translate"
        # Temperature zero uses Whisper's normal fallback on low-confidence windows.
        if request.temperature:
            kwargs["temperature"] = request.temperature
    if options:
        if options.patience is not None:
            kwargs["patience"] = options.patience
        if options.condition_on_previous_text is not None:
            kwargs["condition_on_previous_text"] = options.condition_on_previous_text
        if options.initial_prompt:
            kwargs["initial_prompt"] = options.initial_prompt
    return kwargs


def _raise_if_cuda_oom(exc: Exception, model: str) -> None:
    """Re-raise a CUDA OOM as a typed error suggesting a smaller model.

    No-op for non-OOM exceptions (the caller re-raises the original).
    """
    if isinstance(exc, CudaOutOfMemoryError):
        raise exc
    if _is_cuda_oom(exc):
        raise CudaOutOfMemoryError(
            f"CUDA ran out of memory transcribing with model {model!r}; try a "
            f"smaller model (e.g. small or base) or free GPU memory"
        ) from exc


def _require_faster_whisper() -> None:
    try:
        import faster_whisper  # type: ignore  # noqa: F401
    except Exception as exc:  # pragma: no cover - depends on optional runtime package
        raise RuntimeError("faster-whisper is not installed in this backend") from exc


def _iter_segments_with_progress(
    segments_iter,
    total_seconds: float,
    collected: list,
    request: TranscribeRequest,
    is_cancelled: Callable[[], bool] | None,
    min_progress_interval: float,
) -> Generator[dict, None, None]:
    """Drive the faster-whisper segment generator, appending to ``collected``.

    Preview each decoded segment independently of the progress throttle.
    """
    last_emitted = -min_progress_interval
    segment_iterator = iter(segments_iter)
    while True:
        try:
            segment = next(segment_iterator)
        except StopIteration:
            break
        except Exception as exc:
            _raise_if_cuda_oom(exc, request.model)
            raise
        if is_cancelled is not None and is_cancelled():
            raise TranscriptionCancelled("Transcription cancelled by client")
        collected.append(segment)
        if preview := segment_event(segment, total_seconds):
            yield preview
        processed_seconds = getattr(segment, "end", None)
        if not isinstance(processed_seconds, (int, float)) or not math.isfinite(processed_seconds):
            continue
        if processed_seconds - last_emitted >= min_progress_interval:
            last_emitted = processed_seconds
            yield progress_event(processed_seconds, total_seconds)

    if is_cancelled is not None and is_cancelled():
        raise TranscriptionCancelled("Transcription cancelled by client")


def run_raw(
    request: TranscribeRequest,
    audio_path: Path,
    is_cancelled: Callable[[], bool] | None,
    min_progress_interval: float,
) -> Generator[dict, None, tuple[list, object]]:
    """Engine runner: lease the WhisperModel, decode ``audio_path``, return
    ``(segments, info)`` after yielding progress. Segments are produced lazily,
    so CUDA OOM can surface at ``transcribe`` or during iteration."""
    started = time.monotonic()
    _require_faster_whisper()
    with lease(request.model, effective_device(request.device), effective_compute_type(request.compute_type)) as model:
        load_ms = round((time.monotonic() - started) * 1000)
        kwargs = faster_whisper_transcribe_kwargs(request)
        language = kwargs["language"]
        supported = getattr(model, "supported_languages", None)
        if language and supported and language not in supported:
            raise LanguageNotSupportedError(
                request.model, language, f"Model {request.model!r} does not support language {language!r}."
            )
        try:
            segments_iter, info = model.transcribe(str(audio_path), **kwargs)
        except Exception as exc:
            _raise_if_cuda_oom(exc, request.model)
            raise
        total_seconds = float(getattr(info, "duration", 0.0) or 0.0)
        collected: list = []
        yield from _iter_segments_with_progress(
            segments_iter, total_seconds, collected, request, is_cancelled, min_progress_interval
        )
        return collected, SimpleNamespace(
            language=getattr(info, "language", None),
            duration=getattr(info, "duration", None),
            raw_segments=collected,
            model_load_ms=load_ms,
        )


def run(
    request: TranscribeRequest,
    audio_path: Path,
    is_cancelled: Callable[[], bool] | None,
    min_progress_interval: float,
) -> Generator[dict, None, tuple[list, object]]:
    """Decode audio and return the engine's rendered cue inputs."""
    segments, info = yield from run_raw(request, audio_path, is_cancelled, min_progress_interval)
    return [snap_start_to_words(segment) for segment in segments], info
