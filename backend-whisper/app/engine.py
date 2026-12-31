"""Vocabulary shared by the transcription pipeline and every engine runner.

An engine runner is a generator ``(request, audio_path, is_cancelled,
min_progress_interval)`` that yields progress and provisional segment dicts and returns
``(segments, info)``: segments with ``start``, ``end`` and ``text``, info with
``language`` and ``duration``. This module holds only what runners and their
caller both need, so it imports nothing from the rest of the app.
"""

from __future__ import annotations

import html
import math
import re
import unicodedata
from collections.abc import Callable, Generator
from pathlib import Path
from typing import Protocol


class TranscriptionCancelled(RuntimeError):
    """Raised when a caller requests cancellation mid-transcription.

    Raised from inside the temporary-directory context managers so the ffmpeg
    scratch dir (and any chunk dir) is removed before it propagates.
    """


class LanguageNotSupportedError(RuntimeError):
    """The chosen model cannot transcribe the requested language (HTTP 400)."""

    def __init__(self, model: str, language: str, message: str) -> None:
        super().__init__(message)
        self.model = model
        self.language = language


class EngineUnavailableError(RuntimeError):
    """The model's engine cannot run here, e.g. its binary is missing (HTTP 400)."""

    def __init__(self, model: str, message: str) -> None:
        super().__init__(message)
        self.model = model


class EngineRunner(Protocol):
    def __call__(
        self,
        request: object,
        audio_path: Path,
        is_cancelled: Callable[[], bool] | None,
        min_progress_interval: float,
    ) -> Generator[dict, None, tuple[list, object]]: ...


_CUE_TAG = re.compile(r"</?(?:b|i|u|s|font|c|v|lang|ruby|rt)(?=[\s.>])[^>]*>|<(?:\d+:)?\d\d:\d\d\.\d{3}>", re.I)


def segment_event(segment: object, duration: float | None = None) -> dict | None:
    """Preview only visible speech inside the media, without changing the raw cue."""
    text = getattr(segment, "text", None)
    if not isinstance(text, str):
        return None
    text = text.strip()
    visible = html.unescape(_CUE_TAG.sub("", text))
    if not any(not c.isspace() and unicodedata.category(c) not in {"Cf", "Cc", "Cs"} for c in visible):
        return None
    try:
        start, end = float(segment.start), float(segment.end)
    except (AttributeError, TypeError, ValueError, OverflowError):
        return None
    if not (math.isfinite(start) and math.isfinite(end)):
        return None
    if duration and duration > 0:
        end = min(end, duration)
    if not 0 <= start < end:
        return None
    return {"type": "segment", "start": start, "end": end, "text": text}


def progress_event(processed_seconds: float, total_seconds: float) -> dict:
    pct = max(0.0, min(100.0, processed_seconds / total_seconds * 100.0)) if total_seconds > 0 else 0.0
    return {
        "type": "progress",
        "processedSeconds": round(processed_seconds, 3),
        "totalSeconds": round(total_seconds, 3),
        "pct": round(pct, 2),
    }
