"""OpenAI Whisper wire formats. Recognition, admission and storage stay in the native pipeline."""

from __future__ import annotations

import json
import os
import re
from collections.abc import Iterator

from fastapi import HTTPException
from fastapi.responses import JSONResponse, Response
from pydantic import ValidationError
from starlette.datastructures import FormData

from .catalog import DEFAULT_MODEL_ID, MODELS, descriptor_for
from .engine import segment_event
from .gpu import has_cuda
from .limits import max_beam_size
from .model_manager import ENGINE_AVAILABILITY, is_model_downloaded
from .schemas import OpenAIRequest, WhisperMetrics
from .segments import snap_start_to_words

ALIAS = "whisper-1"
AUDIO_ROUTES = ("/v1/audio/transcriptions", "/v1/audio/translations")
_TIMESTAMP_FIELDS = {"timestamp_granularities[]", "timestamp_granularities"}
_FIELDS = {"file", "model", "language", "prompt", "response_format", "temperature", "stream", "beam"}


def configured_model() -> str:
    model = os.getenv("SUBSMELT_WHISPER_OPENAI_MODEL", "").strip().lower()
    if model and not descriptor_for(model):
        raise ValueError("SUBSMELT_WHISPER_OPENAI_MODEL must name a managed model")
    return model


def _installed() -> Iterator[str]:
    for model in MODELS:
        if is_model_downloaded(model.id) and ENGINE_AVAILABILITY[model.engine]()[0]:
            yield model.id


def _alias_target() -> str:
    # Prefer the app default, then the first installed model in catalog order.
    if configured := configured_model():
        return configured
    if is_model_downloaded(DEFAULT_MODEL_ID):
        return DEFAULT_MODEL_ID
    return next(_installed(), DEFAULT_MODEL_ID)


def model_list() -> dict:
    installed = list(_installed())
    configured = configured_model()
    if installed and (not configured or configured in installed):
        installed.insert(0, ALIAS)
    return {
        "object": "list",
        "data": [{"id": name, "object": "model", "created": 0, "owned_by": "subsmelt"} for name in installed],
    }


def _invalid(message: str, param: str | None = None) -> HTTPException:
    return HTTPException(400, {"code": "invalid_request", "message": message, "param": param})


def parse_form(form: FormData, translate: bool) -> OpenAIRequest:
    """Accept only audio API fields. Never forward native paths, device or safety overrides."""
    for key in form:
        if key in _TIMESTAMP_FIELDS:
            continue
        if key not in _FIELDS:
            raise _invalid("Unsupported audio parameter.")
        if len(form.getlist(key)) != 1 or (key != "file" and not isinstance(form[key], str)):
            raise _invalid("Expected a single value.", key)
    model = str(form.get("model", "")).strip().lower()
    if model == ALIAS:
        model = _alias_target()
    descriptor = descriptor_for(model)
    if not descriptor:
        raise _invalid("Use whisper-1 or a model from /v1/models.", "model")
    if translate and not descriptor.supports.translate_task:
        raise _invalid("English translation requires a multilingual Whisper model trained for translation.", "model")

    fmt = form.get("response_format", "json")
    timestamps = [value for key in _TIMESTAMP_FIELDS for value in form.getlist(key)]
    if timestamps and (fmt != "verbose_json" or any(value not in ("word", "segment") for value in timestamps)):
        raise _invalid("Use word or segment timestamps with verbose_json.", "timestamp_granularities")
    language = str(form.get("language", "auto")).strip().lower()
    if not re.fullmatch(r"auto|[a-z]{2,3}(-[a-z0-9]{2,8})?", language):
        raise _invalid("Use a language code or auto.", "language")
    beam = form.get("beam")
    if beam is not None:
        if not descriptor.supports.beam_size:
            raise _invalid("This model does not support beam search.", "beam")
        if not re.fullmatch(r"[0-9]{1,10}", beam):
            raise _invalid(f"Beam size must be an integer from 1 to {max_beam_size()}.", "beam")
    if form.get("prompt") and not descriptor.supports.prompt:
        raise _invalid("This model does not support prompts.", "prompt")

    cuda = descriptor.engine != "whispercpp" and has_cuda()
    try:
        request = OpenAIRequest(
            input_path="",  # Set by the upload handler after saving the file.
            model=model,
            task="translate" if translate else "transcribe",
            language=language,
            device="cuda" if cuda else "cpu",
            compute_type="float16" if cuda else "int8",
            output_format=fmt if fmt in ("vtt", "srt") else "txt",
            response_format=fmt,
            temperature=form.get("temperature", 0),
            stream=form.get("stream", False),
            include_words="word" in timestamps,
            advanced_options={
                "initial_prompt": form.get("prompt"),
                "beam_size": int(beam) if beam is not None else None,
                "word_timestamps": True,
            },
        )
    except ValidationError as exc:
        field = exc.errors(include_input=False, include_context=False)[0]["loc"][-1]
        if field == "beam_size":
            raise _invalid(f"Beam size must be an integer from 1 to {max_beam_size()}.", "beam") from None
        raise _invalid(f"Invalid {field}.", field) from None
    if request.temperature and descriptor.engine != "whisper":
        raise _invalid("This model does not support temperature.", "temperature")
    if request.stream and fmt != "json":
        raise _invalid("Use response_format=json for streaming text.", "response_format")
    return request


def _words(segment: object, start: float, end: float) -> Iterator[dict]:
    for word in getattr(segment, "words", None) or ():
        label = (getattr(word, "word", None) or getattr(word, "text", "")).strip()
        left, right = getattr(word, "start", None), getattr(word, "end", None)
        if label and left is not None and right is not None and left < end and right > start and right > left:
            yield {"word": label, "start": max(start, left), "end": min(end, right)}


def verbose_result(request: OpenAIRequest, segments: list, duration: float | None, language: str | None) -> dict:
    cues = []
    words = []
    for segment in segments:
        cue = segment_event(snap_start_to_words(segment), duration)
        if not cue:
            continue
        del cue["type"]
        if metrics := WhisperMetrics.from_segment(segment):
            cue.update(metrics.model_dump())
        cues.append({"id": len(cues), **cue})
        if request.include_words:
            words.extend(_words(segment, cue["start"], cue["end"]))
    return {
        "task": request.task,
        "language": "english" if request.task == "translate" else language,
        "duration": duration,
        "segments": cues,
        "text": " ".join(cue["text"] for cue in cues),
        **({"words": words} if request.include_words else {}),
    }


def _text(result: dict) -> str:
    return " ".join(result["content"].splitlines())


def response(request: OpenAIRequest, result: dict) -> Response:
    fmt = request.response_format
    if fmt == "verbose_json":
        return JSONResponse(verbose_result(request, result["raw_segments"], result["duration"], result["language"]))
    if fmt == "json":
        return JSONResponse({"text": _text(result)})
    media_type = {"srt": "application/x-subrip", "vtt": "text/vtt", "text": "text/plain"}[fmt]
    return Response(result["content"], media_type=media_type)


def error_response(status: int, detail: object, headers: dict | None = None) -> JSONResponse:
    data = detail if isinstance(detail, dict) else {}
    code = data.get("code", "invalid_request")
    message = data.get("message", "Invalid audio request.")
    if code == "model_not_downloaded":
        message = f"Download the {data['model']} model in SubSmelt before using it."
    if code == "engine_unavailable":
        message = "The engine for this model is unavailable on the speech server."
    if status >= 500 and code != "backend_busy":
        message = "Speech processing failed."
    error = {
        "message": message,
        "type": "server_error" if status >= 500 else "invalid_request_error",
        "param": data.get("param"),
        "code": code,
    }
    return JSONResponse({"error": error}, status_code=status, headers=headers)


def sse_frame(event: dict, first: bool) -> bytes:
    kind = event["type"]
    if kind == "segment":
        payload = {"type": "transcript.text.delta", "delta": ("" if first else " ") + event["text"]}
    elif kind == "result":
        payload = {"type": "transcript.text.done", "text": _text(event)}
    elif kind == "error":
        payload = {"error": {"code": event["code"], "message": "Speech processing failed.", "type": "server_error"}}
    else:
        return b": progress\n\n"
    frame = f"data: {json.dumps(payload)}\n\n"
    if kind != "segment":
        frame += "data: [DONE]\n\n"
    return frame.encode()
