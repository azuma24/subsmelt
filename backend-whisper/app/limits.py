"""Host-controlled limits shared by the HTTP layer and speech engines."""

from __future__ import annotations

import os


def positive_env(name: str, default: int) -> int:
    raw = os.environ.get(name) or str(default)
    try:
        value = int(raw)
    except ValueError:
        raise ValueError(f"{name} must be a positive integer; got {raw!r}") from None
    if value < 1:
        raise ValueError(f"{name} must be a positive integer; got {raw!r}")
    return value


def _engine_limit(name: str, default: int) -> int:
    # The Whisper engines take native integer parameters, unlike Python's
    # unbounded int. Refuse invalid host settings before the first request.
    value = positive_env(name, default)
    if value > 2_147_483_647:
        raise ValueError(f"{name} must not exceed 2147483647")
    return value


def cpu_threads() -> int | None:
    name = "SUBSMELT_WHISPER_CPU_THREADS"
    return _engine_limit(name, 1) if os.environ.get(name) else None


def max_beam_size() -> int:
    return _engine_limit("SUBSMELT_WHISPER_MAX_BEAM_SIZE", 10)
