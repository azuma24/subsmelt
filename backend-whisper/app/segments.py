from __future__ import annotations

import math
import os
import unicodedata
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, replace
from types import SimpleNamespace

from .word_timing import CLAUSE_END, MAX_GAP_S, MIN_CUE_S, SENTENCE_END, Word, word_runs


def _load_segmenter():
    mode = os.environ.get("SUBSMELT_NATIVE")
    if mode == "off":
        return None
    try:
        from . import _segmenter as native

        if not callable(getattr(native, "align_words", None)) or not callable(getattr(native, "split_words", None)):
            raise ImportError("Missing native segmenter function")
        return native
    except ImportError:
        if mode == "required":
            raise
        return None


_segmenter = _load_segmenter()


@dataclass(frozen=True)
class Segment:
    """An immutable transcript cue with a time range and text."""

    start: float
    end: float
    text: str
    words: tuple[Word, ...] = ()

    @property
    def duration(self) -> float:
        return self.end - self.start


def has_wide_chars(text: str) -> bool:
    """True when ``text`` holds East Asian wide/fullwidth characters (CJK), the
    scripts that carry no spaces and so must be measured per character."""
    return any(unicodedata.east_asian_width(ch) in ("W", "F") for ch in text)


def _attaches(previous: str, text: str) -> bool:
    part = text.strip()
    if all(char in SENTENCE_END + CLAUSE_END or unicodedata.category(char) in ("Pe", "Pf") for char in part):
        return True
    previous = previous.strip()
    if all(unicodedata.category(char) in ("Ps", "Pi") for char in previous):
        return True
    # A decoder can provide separate timing tokens for each part of a decimal.
    return (
        not text[0].isspace()
        and len(previous) > 1
        and previous[-1] == "."
        and previous[-2].isdecimal()
        and part[0].isdecimal()
    )


def _aligned_words(item: object, text: str, start: float, end: float) -> tuple[Word, ...]:
    """Keep the source spacing and punctuation. An incomplete alignment falls back as a whole cue."""
    words = getattr(item, "words", None) or ()
    if not words:
        return ()
    if _segmenter and isinstance(words, (list, tuple)) and math.isfinite(start) and math.isfinite(end):
        try:
            raw = [(getattr(w, "word", getattr(w, "text", "")), w.start, w.end) for w in words]
            return tuple(Word(*word) for word in _segmenter.align_words(text, start, end, raw, _attaches))
        except (AttributeError, TypeError, ValueError, OverflowError):
            # Nonstandard tokens (e.g. a timestamp as text) need Python's coercion rules.
            pass

    aligned: list[Word] = []
    cursor = 0
    last_start = -math.inf
    for word in words:
        raw_text = getattr(word, "word", getattr(word, "text", ""))
        if not isinstance(raw_text, str):
            return ()
        part = raw_text.strip()
        if not part:
            continue
        content_start = cursor
        while content_start < len(text) and text[content_start].isspace():
            content_start += 1
        if not text.startswith(part, content_start):
            return ()
        next_cursor = content_start + len(part)
        fragment = text[cursor:next_cursor]
        cursor = next_cursor
        try:
            word_start, word_end = float(word.start), float(word.end)
        except (AttributeError, TypeError, ValueError):
            return ()
        if not (math.isfinite(word_start) and math.isfinite(word_end) and last_start <= word_start <= word_end):
            return ()
        last_start = word_start
        word_start = min(end, max(start, word_start))
        word_end = min(end, max(start, word_end))
        if aligned:
            previous = aligned[-1]
            if (
                word_end <= max(word_start, previous.end)
                or previous.end <= previous.start
                or _attaches(previous.text, fragment)
            ):
                aligned[-1] = Word(previous.text + fragment, previous.start, max(previous.end, word_end))
                continue
            word_start = max(previous.end, word_start)
        aligned.append(Word(fragment, word_start, word_end))

    if text[cursor:].strip() or not aligned or aligned[-1].end <= aligned[0].start:
        return ()
    return tuple(aligned)


def _to_segment(item: object, *, end: float | None = None) -> Segment:
    """Normalize a whisper segment (or any start/end/text object) to a Segment."""
    if isinstance(item, Segment) and end is None:
        return item
    start = float(item.start)
    end = float(item.end) if end is None else end
    text = str(item.text)
    return Segment(start, end, text, _aligned_words(item, text, start, end))


def normalize_segments(segments: Iterable[object]) -> list[Segment]:
    return [_to_segment(item) for item in segments]


def snap_start_to_words(item: object) -> object:
    """Move a cue's start to its first word when the model stretched it back
    over lead-in silence.

    Faster-whisper routinely pins the opening segment to 0:00 while the first
    word is spoken seconds later; the per-word timestamps are measurements of
    where speech actually begins, the segment start is an estimate. Words are
    preserved; segments without word timestamps, and cues whose first word does not begin after the
    segment's own start, are returned unchanged.
    """
    words = getattr(item, "words", None) or []
    try:
        first = next(float(word.start) for word in words if getattr(word, "start", None) is not None)
    except (StopIteration, TypeError, ValueError):
        return item
    start = float(getattr(item, "start", 0.0) or 0.0)
    end = float(getattr(item, "end", 0.0) or 0.0)
    # Only snap forward inside the cue. Word clocks can drift to or past their
    # own segment's end; snapping there would leave a zero-length cue players
    # never show, or an inverted one, so the segment keeps its timing.
    if not start < first < end:
        return item
    return SimpleNamespace(
        start=first,
        end=end,
        text=str(getattr(item, "text", "") or ""),
        words=words,
    )


def clamp_to_duration(
    segments: Sequence[Segment],
    duration: float | None,
) -> list[Segment]:
    """Drop cues that begin at or after the audio ends; pull late ends back.

    Speech models invent tail text on trailing silence, music or credits, and
    their timestamps are model estimates that can run past the file. The decoded
    audio duration is the authority: nothing spoken exists after it, so a cue
    that *starts* there is hallucination and is dropped, and one that merely
    *overruns* is truncated. An unknown or non-positive duration leaves the
    segments untouched.
    """
    if not duration or duration <= 0:
        return list(segments)

    clamped: list[Segment] = []
    for segment in segments:
        if segment.start >= duration:
            continue
        if segment.end > duration:
            segment = _to_segment(segment, end=duration)
        clamped.append(segment)
    return clamped


def _timed_cues(words: Sequence[Word], max_duration: float) -> Iterable[Segment]:
    if _segmenter:
        try:
            raw = [(word.text, word.start, word.end) for word in words]
            cues = _segmenter.split_words(raw, max_duration, MAX_GAP_S, SENTENCE_END, CLAUSE_END)
            return (Segment(start, end, text) for text, start, end in cues)
        except (TypeError, ValueError, OverflowError):
            # Python strings can contain lone surrogates that cannot enter Rust.
            pass
    runs = word_runs(words, lambda run: run[-1].end - run[0].start > max_duration)
    return (Segment(run[0].start, run[-1].end, "".join(word.text for word in run).strip()) for run in runs)


def split_long_segments(
    segments: Sequence[Segment], max_duration: float | None, *, audio_duration: float | None = None
) -> list[Segment]:
    """Split overlong cues at measured word boundaries when available.

    For a cue without usable word timing, distribute its text across equal time slices.
    """
    if not max_duration or max_duration <= 0:
        return list(segments)

    result: list[Segment] = []
    short_cues: list[tuple[int, float]] = []
    min_duration = min(MIN_CUE_S, max_duration)
    for segment in segments:
        if segment.duration <= max_duration:
            result.append(segment)
            continue
        if segment.words:
            for cue in _timed_cues(segment.words, max_duration):
                if cue.duration < min_duration:
                    short_cues.append((len(result), segment.end))
                result.append(cue)
        else:
            result.extend(_split_one(segment, max_duration))

    # A duration cut can leave a single very short word at the end of a cue.
    # Hold it into available silence without moving its measured onset.
    audio_end = audio_duration if audio_duration and audio_duration > 0 else math.inf
    for index, source_end in short_cues:
        cue = result[index]
        if index + 1 < len(result):
            limit = result[index + 1].start
        else:
            limit = source_end if audio_end == math.inf else audio_end
        end = min(cue.start + min_duration, limit, audio_end)
        if end > cue.end:
            result[index] = replace(cue, end=end)
    return result


def _split_one(segment: Segment, max_duration: float) -> list[Segment]:
    stripped = segment.text.strip()
    words = stripped.split()
    # Unspaced CJK text is one "word"; split it by character. A lone Latin word
    # (or a URL) stays whole, as before.
    if len(words) == 1 and has_wide_chars(stripped):
        units, joiner = list(stripped), ""
    else:
        units, joiner = words, " "
    # Number of chunks needed so each is <= max_duration.
    chunks = max(1, math.ceil(segment.duration / max_duration))
    chunks = min(chunks, len(units)) if units else 1
    if chunks <= 1:
        return [segment]

    total = segment.duration
    slice_dur = total / chunks
    pieces: list[Segment] = []
    for index in range(chunks):
        start = segment.start + slice_dur * index
        end = segment.end if index == chunks - 1 else segment.start + slice_dur * (index + 1)
        # Distribute units proportionally across chunks.
        unit_start = round(len(units) * index / chunks)
        unit_end = round(len(units) * (index + 1) / chunks)
        if index == chunks - 1:
            unit_end = len(units)
        pieces.append(Segment(start=start, end=end, text=joiner.join(units[unit_start:unit_end])))
    return pieces


def postprocess_segments(
    segments: Iterable[object],
    *,
    max_subtitle_duration: float | None = None,
    audio_duration: float | None = None,
) -> list[Segment]:
    """Normalize the segments and split them by duration.

    Line-wrapping (``max_line_length``) is applied later by the formatters, so it
    is intentionally not handled here. Without a duration limit the segments are
    returned normalized but otherwise untouched.
    """
    normalized = normalize_segments(segments)
    if max_subtitle_duration:
        normalized = split_long_segments(normalized, max_subtitle_duration, audio_duration=audio_duration)
    return normalized
