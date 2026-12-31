from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import secrets
import tempfile
import threading
import time
from collections.abc import AsyncIterator, Callable, Coroutine, Iterator
from concurrent.futures import CancelledError as FutureCancelledError
from concurrent.futures import TimeoutError as FutureTimeoutError
from contextlib import asynccontextmanager
from contextvars import copy_context
from pathlib import Path

import anyio
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Query, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response, StreamingResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import Headers
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.formparsers import MultiPartException
from starlette.routing import get_route_path
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from . import openai_audio
from .admission import admission, current_reservation, run_blocking, wait_for_cleanup
from .audio import AudioStreamSelectionError
from .catalog import ADVERTISED_MODELS
from .engine import EngineUnavailableError, LanguageNotSupportedError, TranscriptionCancelled
from .gpu import apple_gpu_info, cuda_device_count, effective_device, gpu_info, host_info, total_free_vram_mb
from .limits import cpu_threads, max_beam_size, positive_env
from .log_state import get_log_state, log_file_path
from .model_cache import describe_model_cache
from .model_loader import (
    CudaOutOfMemoryError,
    CudaUnavailableError,
    InvalidComputeTypeError,
    ModelWeightsMissingError,
    resident_cuda_model_id,
    unload_model,
)
from .model_manager import (
    ModelDownload,
    ModelDownloadInProgressError,
    ModelInUseError,
    ModelNotDownloadedError,
    UnknownModelError,
    assert_engine_available,
    assert_model_downloaded,
    cancel_model_download,
    delete_model,
    describe_model_info,
    describe_models,
    find_model_download,
    normalize_model,
    shutdown_model_downloads,
    start_model_download,
)
from .nemotron_runtime import availability as nemo_speech_availability
from .nemotron_runtime import binary_version as nemo_speech_version
from .preflight import (
    DISK_FREE_UNKNOWN,
    available_ram_mb,
    disk_free_mb,
    effective_free_vram_mb,
    evaluate_disk_safety,
    evaluate_gpu_safety,
    evaluate_model_safety,
    ffmpeg_available,
    total_ram_mb,
)
from .schemas import (
    HealthResponse,
    OpenAIRequest,
    TranscribeRequest,
    UploadTranscribeResponse,
)
from .secret_file import secret_from_env
from .transcribe import (
    assert_language_supported,
    elapsed_ms,
    fake_transcribe_for_tests,
    fake_transcribe_streaming_for_tests,
    run_transcription,
    run_transcription_streaming,
)
from .version import TRANSPORT_MODES, backend_version

ALLOW_UNSAFE = os.environ.get("SUBSMELT_WHISPER_ALLOW_UNSAFE", "0") == "1"
USE_FAKE_TRANSCRIBE = os.environ.get("SUBSMELT_WHISPER_FAKE", "0") == "1"
#: Matches the Node client's upload cap (src/server/transcription/http-upload.ts).
DEFAULT_MAX_UPLOAD_MB = 5120
UPLOAD_ROUTES = ("/transcribe/upload", "/transcribe/upload/stream", *openai_audio.AUDIO_ROUTES)
#: A sender that lost power or its network never closes the connection, and its
#: upload would hold the transcription slot until a restart.
UPLOAD_IDLE_SECONDS = 120


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    _configured_token()  # An invalid mounted auth secret must prevent startup.
    _request_limits()
    openai_audio.configured_model()
    cpu_threads()
    max_beam_size()
    try:
        yield
    finally:
        await run_in_threadpool(shutdown_model_downloads)


app = FastAPI(title="Subsmelt Whisper Backend", version=backend_version(), lifespan=_lifespan)
log = logging.getLogger(__name__)


def _configured_token() -> str:
    """The shared-secret token, read from the environment at request time.

    Read live (not cached at import) so tests and the launcher can set/unset
    ``SUBSMELT_WHISPER_TOKEN`` per process without re-importing the module. An
    empty/unset value means auth is DISABLED (the localhost dev default).
    """
    return (secret_from_env("SUBSMELT_WHISPER_TOKEN") or "").strip()


def auth_required() -> bool:
    """True when a non-empty shared-secret token is configured."""
    return bool(_configured_token())


def require_token(
    authorization: str | None = Header(default=None),
    x_subsmelt_token: str | None = Header(default=None, alias="X-Subsmelt-Token"),
) -> None:
    """FastAPI dependency enforcing the optional shared-secret token (Phase 1).

    When no token is configured, this is a no-op so localhost dev keeps working
    exactly as before. When a token IS configured, the request must present it
    via ``Authorization: Bearer <token>`` or ``X-Subsmelt-Token: <token>``;
    a missing or mismatched token yields 401. The comparison uses
    ``secrets.compare_digest`` so it is constant-time and not vulnerable to
    timing attacks.
    """
    if not auth_required():
        return  # Auth disabled.
    if not _token_matches(_presented_token(authorization, x_subsmelt_token)):
        raise _unauthorized()


def _unauthorized() -> HTTPException:
    return HTTPException(
        status_code=401,
        detail={"code": "unauthorized", "message": "Invalid or missing whisper backend token"},
    )


def _presented_token(authorization: str | None, x_subsmelt_token: str | None) -> str:
    if authorization:
        scheme, _, value = authorization.partition(" ")
        if scheme.lower() == "bearer" and value:
            return value.strip()
    return (x_subsmelt_token or "").strip()


def _token_matches(presented: str) -> bool:
    # Compare bytes: compare_digest raises TypeError on a non-ASCII str, which
    # would turn a bad token into a 500 instead of a 401.
    expected = _configured_token()
    return bool(presented) and secrets.compare_digest(presented.encode("utf-8"), expected.encode("utf-8"))


def _max_upload_mb() -> int:
    return positive_env("SUBSMELT_WHISPER_MAX_UPLOAD_MB", DEFAULT_MAX_UPLOAD_MB)


def _upload_too_large() -> HTTPException:
    return HTTPException(
        status_code=413,
        detail={"code": "upload_too_large", "message": f"Upload exceeds {_max_upload_mb()} MB"},
    )


def _request_limits() -> tuple[int, int, int]:
    _max_upload_mb()
    return (
        positive_env("SUBSMELT_WHISPER_MAX_ACTIVE_TRANSCRIPTIONS", 1),
        positive_env("SUBSMELT_WHISPER_MAX_JSON_BYTES", 1024 * 1024),
        positive_env("SUBSMELT_WHISPER_BUSY_RETRY_AFTER_SECONDS", 5),
    )


def _refusal(path: str, exc: StarletteHTTPException) -> JSONResponse:
    if path.startswith("/v1/"):
        return openai_audio.error_response(exc.status_code, exc.detail, exc.headers)
    return JSONResponse({"detail": exc.detail}, status_code=exc.status_code, headers=exc.headers)


class _RequestGate:
    """Authenticate, bound bodies, and reserve work before FastAPI reads them."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        # Match Starlette's route even when an ASGI mount adds a URL prefix.
        path = get_route_path(scope).rstrip("/") if scope["type"] == "http" else ""
        upload = path in UPLOAD_ROUTES
        protected = upload or path in ("/models", "/v1/models") or path.startswith("/models/")
        if not protected:
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        if auth_required() and not _token_matches(
            _presented_token(headers.get("authorization"), headers.get("x-subsmelt-token"))
        ):
            await _refusal(path, _unauthorized())(scope, receive, send)
            return
        active_limit, json_limit, retry_after = _request_limits()
        limit_bytes = _max_upload_mb() * 1024 * 1024 if upload else json_limit
        too_large = (
            _upload_too_large()
            if upload
            else HTTPException(
                status_code=413,
                detail={"code": "json_too_large", "message": f"JSON body exceeds {json_limit} bytes"},
            )
        )
        length = headers.get("content-length", "")
        if length.isdigit() and int(length) > limit_bytes:
            await _refusal(path, too_large)(scope, receive, send)
            return
        transcription = upload and scope["method"] == "POST"
        reservation = admission.acquire(active_limit) if transcription else None
        if transcription and reservation is None:
            busy = HTTPException(
                status_code=503,
                detail={
                    "code": "backend_busy",
                    "message": "Whisper backend is busy; retry after the current transcription finishes",
                },
                headers={"Retry-After": str(retry_after)},
            )
            await _refusal(path, busy)(scope, receive, send)
            return
        received = 0
        exceeded = False
        body_complete = False

        async def capped_receive() -> Message:
            nonlocal received, exceeded, body_complete
            if upload and not body_complete:
                try:
                    message = await asyncio.wait_for(receive(), UPLOAD_IDLE_SECONDS)
                except asyncio.TimeoutError:
                    raise MultiPartException(f"No upload data for {UPLOAD_IDLE_SECONDS} seconds") from None
            else:
                message = await receive()
            if upload and not body_complete and message["type"] == "http.disconnect":
                # Starlette closes partial multipart spools only on this exception.
                raise MultiPartException("Upload disconnected")
            if message["type"] == "http.request" and not message.get("more_body", False):
                body_complete = True
            received += len(message.get("body") or b"")
            if received > limit_bytes:
                exceeded = True
                if upload:
                    raise MultiPartException("Upload exceeds body limit")
                raise too_large
            return message

        async def capped_send(message: Message) -> None:
            if exceeded:
                # Multipart parsing maps its cleanup exception to 400. Preserve
                # the public 413 contract after the parser has closed its files.
                if message["type"] == "http.response.start":
                    await _refusal(path, too_large)(scope, receive, send)
            else:
                await send(message)

        token = current_reservation.set(reservation)
        try:
            await self.app(scope, capped_receive, capped_send)
        finally:
            current_reservation.reset(token)
            if reservation is not None:
                reservation.release()


app.add_middleware(_RequestGate)


class _UploadRoute(APIRoute):
    def get_route_handler(self) -> Callable[[Request], Coroutine[None, None, Response]]:
        handler = super().get_route_handler()
        if self.path not in UPLOAD_ROUTES:
            return handler

        async def handle_upload(original: Request) -> Response:
            receiving: asyncio.Task[Message] | None = None
            cancelled = False
            parsing = True

            async def receive() -> Message:
                nonlocal receiving
                if not parsing:
                    return await original.receive()
                if cancelled:
                    raise MultiPartException("Upload cancelled")
                receiving = asyncio.create_task(original.receive())
                try:
                    return await receiving
                except asyncio.CancelledError:
                    # Let Starlette close partial forms after its last write.
                    raise MultiPartException("Upload cancelled") from None
                finally:
                    receiving = None

            def cancel_receive() -> None:
                nonlocal cancelled
                cancelled = True
                if receiving is not None:
                    receiving.cancel()

            request = Request(original.scope, receive)

            async def parse_form() -> None:
                with anyio.CancelScope(shield=True):
                    try:
                        await request.form()
                    except StarletteHTTPException:
                        raise
                    except Exception as exc:
                        raise HTTPException(status_code=400, detail="There was an error parsing the body") from exc

            try:
                # The parser keeps ownership of disk writes even on Task.cancel().
                await wait_for_cleanup(asyncio.create_task(parse_form()), cancel_receive)
                parsing = False
                return await handler(request)
            except BaseException as exc:
                # A final body chunk can finish parsing without another receive.
                with anyio.CancelScope(shield=True):
                    await wait_for_cleanup(asyncio.create_task(request.close()))
                if self.path in openai_audio.AUDIO_ROUTES:
                    if isinstance(exc, StarletteHTTPException):
                        return _refusal(self.path, exc)
                    if isinstance(exc, RequestValidationError):
                        return openai_audio.error_response(
                            400, {"message": "A multipart audio file and model are required."}
                        )
                raise

        return handle_upload


app.router.route_class = _UploadRoute


def capabilities() -> dict:
    """Advertise the backend's real capabilities, probed at request time.

    ``devices`` always includes ``cpu``; ``cuda`` is added only when CTranslate2
    reports at least one CUDA device. ``computeTypes`` gains the GPU-only
    float16 variants when CUDA is present. ``gpus`` lists detected GPUs with
    VRAM (empty on a CPU-only box). All probes degrade gracefully — never raise.
    """
    has_cuda = cuda_device_count() > 0
    devices = ["cpu"]
    compute_types = ["int8", "float32"]
    if has_cuda:
        devices.append("cuda")
        compute_types = ["int8", "float32", "float16", "int8_float16"]
    return {
        # version + transportModes: surfaced via /health and /version so the
        # SubSmelt readiness panel can show the server version and transport.
        "version": backend_version(),
        "transportModes": TRANSPORT_MODES,
        "liveText": True,
        "openaiAudio": True,
        # authRequired tells the client a shared-secret token must be sent on
        # the gated routes (/models, /transcribe/upload and /v1). It is
        # surfaced via /health (which stays open) so an unauthenticated
        # reachability check can still learn a token is needed.
        "authRequired": auth_required(),
        # ``models`` stays a plain id list for older clients; ``modelInfo`` is
        # the descriptor per model, both derived from the catalog.
        "models": list(ADVERTISED_MODELS),
        "modelInfo": describe_model_info(),
        "nemoSpeech": {"available": nemo_speech_availability()[0], "version": nemo_speech_version()},
        "devices": devices,
        "computeTypes": compute_types,
        "cpuThreads": cpu_threads(),
        "maxBeamSize": max_beam_size(),
        # The Apple GPU is listed here only; gpu_info() stays NVIDIA-only so the
        # VRAM preflight never gates a Mac, where memory is shared with the CPU.
        "gpus": gpu_info() + apple_gpu_info(),
        "host": host_info(),
        "outputFormats": ["srt", "vtt", "txt", "ass"],
        "audioStreamSelection": True,
        "vad": True,
        "advancedOptions": {
            "beamSize": True,
            "patience": True,
            "conditionOnPreviousText": True,
            "wordTimestamps": True,
            "initialPrompt": True,
        },
    }


def _health_model_cache(model: str, free_ram: int, disclose_paths: bool) -> dict:
    """The /health model-cache block, safe for an open endpoint.

    Only advertised ids touch the filesystem (an arbitrary path would make the
    open endpoint an existence oracle), and cache paths are returned only to a
    caller that could read them anyway (see ``_is_trusted_caller``).
    """
    selected = (model or "small").strip() or "small"
    if selected.lower() not in ADVERTISED_MODELS:
        safety = evaluate_model_safety("small", free_ram)
        return {
            "model": selected,
            "cached": None,
            "cache_root": None,
            "cache_path": None,
            "first_run_download_expected": False,
            "required_ram_mb": safety["required_ram_mb"],
            "recommended_ram_mb": safety["recommended_ram_mb"],
            "suggested_model": None,
            "warning": "Selected model is not one this backend manages; cache status is unknown.",
        }
    info = dict(describe_model_cache(selected, free_ram))
    if not disclose_paths:
        info["cache_root"] = None
        info["cache_path"] = None
    return info


@app.get("/health", response_model=HealthResponse, response_model_by_alias=True)
def health(
    request: Request,
    model: str = Query(default="small"),
    authorization: str | None = Header(default=None),
    x_subsmelt_token: str | None = Header(default=None, alias="X-Subsmelt-Token"),
) -> HealthResponse:
    free_ram = available_ram_mb()
    presented = _presented_token(authorization, x_subsmelt_token)
    trusted = _is_trusted_caller(request, presented)
    return HealthResponse(
        ffmpeg=ffmpeg_available(),
        total_ram_mb=total_ram_mb(),
        available_ram_mb=free_ram,
        capabilities=capabilities(),
        model_cache=_health_model_cache(model, free_ram, disclose_paths=trusted),
        log_state=get_log_state(),
        token_accepted=_token_matches(presented) if auth_required() else None,
    )


@app.get("/version")
def version() -> dict:
    """Backend version + capabilities + supported transports (plan Phase 5).

    Open (no auth) like ``/health`` so a client can learn the server version and
    transport modes before presenting a token. ``capabilities`` already embeds
    ``version``/``transportModes``; they are also hoisted to the top level here
    for a stable, minimal contract.
    """
    caps = capabilities()
    return {
        "version": backend_version(),
        "transportModes": TRANSPORT_MODES,
        "capabilities": caps,
    }


#: Cap on how much of the log file the tail endpoint will read off disk. The
#: handler rotates at 5 MB, so this bounds the response without truncating any
#: realistic request.
_LOG_TAIL_MAX_BYTES = 512 * 1024
_LOG_TAIL_MAX_LINES = 2000

#: Client addresses that count as local, including the IPv4-mapped IPv6 form.
_LOOPBACK_CLIENTS = {"127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"}


def _is_trusted_caller(request: Request, presented: str) -> bool:
    """The disclosure rule as a predicate: a valid token, or a local caller on a
    tokenless install. Same rule ``require_token_or_loopback`` enforces for
    ``/logs``, for endpoints that stay open but carry some data worth gating."""
    if auth_required():
        return _token_matches(presented)
    host = (request.client.host if request.client else "") or ""
    return host in _LOOPBACK_CLIENTS


def require_token_or_loopback(
    request: Request,
    _auth: None = Depends(require_token),
) -> None:
    """Stricter than ``require_token`` — for endpoints that *disclose* data.

    ``require_token`` is deliberately a no-op when no token is configured, so
    localhost development keeps working. That is defensible for endpoints that
    only act on a request, but the log tail hands back accumulated content —
    media paths, request detail, tracebacks — and ``run_server`` binds 0.0.0.0
    by default. On a tokenless install that would let any host on the network
    read the log, which is a disclosure primitive the backend did not previously
    offer.

    So: if a token is configured, the normal check applies. If it is not, the
    caller must be local. Cross-host reads always require a token.
    """
    if auth_required():
        return  # require_token already validated the presented token.
    host = (request.client.host if request.client else "") or ""
    if host in _LOOPBACK_CLIENTS:
        return
    raise HTTPException(
        status_code=403,
        detail={
            "code": "token-required",
            "message": (
                "Reading logs from another host requires a backend token. Set "
                "SUBSMELT_WHISPER_TOKEN on the backend and the matching token "
                "in SubSmelt → Settings → Speech to Text."
            ),
        },
    )


@app.get("/logs")
def logs(
    lines: int = Query(default=200, ge=1, le=_LOG_TAIL_MAX_LINES),
    _auth: None = Depends(require_token_or_loopback),
) -> dict:
    """Tail the server log so clients don't need filesystem access to the host.

    Gated by ``require_token_or_loopback``: a configured token, or a local
    caller. Not open the way /health and /version are — log lines carry media
    paths and request detail.

    Reads only the last chunk of the file rather than the whole thing — the
    rotating handler allows 5 MB per file and a caller only ever wants the end.
    Never raises for an absent or unreadable file: "no log" is a normal state
    (file logging off, or nothing written yet) and the caller gets that as data.
    """
    state = get_log_state()
    path_str = log_file_path()
    result: dict = {
        "file": path_str,
        "active": bool(state.get("active")),
        "error": state.get("error"),
        "lines": [],
    }
    if not path_str:
        return result
    try:
        path = Path(path_str)
        if not path.exists():
            result["error"] = result["error"] or "log file does not exist yet"
            return result
        size = path.stat().st_size
        with path.open("rb") as fh:
            if size > _LOG_TAIL_MAX_BYTES:
                fh.seek(size - _LOG_TAIL_MAX_BYTES)
                fh.readline()  # drop the partial line the seek landed inside
            raw = fh.read()
        text = raw.decode("utf-8", errors="replace")
        result["lines"] = text.splitlines()[-lines:]
        result["truncated"] = size > _LOG_TAIL_MAX_BYTES
    except OSError as exc:
        result["error"] = f"could not read log file: {exc}"
    return result


@app.get("/models")
def list_models(_auth: None = Depends(require_token)) -> dict:
    """List every advertised model with cache + resource metadata.

    ``downloaded``/``cachePath`` reflect the on-disk HF cache; ``sizeMb`` is the
    real on-disk size when present, else an APPROXIMATE download estimate.
    Models are never auto-downloaded — this endpoint is read-only.
    """
    return {"models": describe_models()}


class ModelDownloadRequest(BaseModel):
    model: str


STREAM_BUFFER_EVENTS = 16


class _TranscriptionStreamResponse(StreamingResponse):
    media_type = "application/x-ndjson"

    def __init__(self, stream: AsyncIterator[bytes], cancel_event: threading.Event, **kwargs) -> None:
        super().__init__(stream, **kwargs)
        self.cancel_event = cancel_event

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            # ASGI 2.4 send errors can leave the iterator suspended at a yield.
            self.cancel_event.set()
            await self.body_iterator.aclose()


def _event_stream(
    gen: Iterator[dict],
    cancel_event: threading.Event,
    cleanup: Callable[[], None] | None = None,
    *,
    sse: bool = False,
) -> AsyncIterator[bytes]:
    """A bounded, lossless bridge whose worker owns generator and file cleanup."""
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue(maxsize=STREAM_BUFFER_EVENTS)
    done = object()
    reservation = current_reservation.get()
    if reservation is not None:
        reservation.retain()

    def post(item: object) -> bool:
        if cancel_event.is_set() or loop.is_closed():
            return False
        put = queue.put(item)
        try:
            pending = asyncio.run_coroutine_threadsafe(put, loop)
        except RuntimeError:
            put.close()
            return False
        while True:
            try:
                pending.result(timeout=0.1)
                return True
            except FutureTimeoutError:
                if cancel_event.is_set() or loop.is_closed():
                    pending.cancel()
                    return False
            except FutureCancelledError:
                return False

    def drive() -> None:
        try:
            for item in gen:
                if not post(item):
                    break
        except TranscriptionCancelled:
            pass
        except Exception as exc:
            post(_stream_error_line(exc))
        finally:
            try:
                gen.close()
            except Exception:
                log.exception("stream generator cleanup failed")
            try:
                if cleanup is not None:
                    cleanup()
            except Exception:
                log.exception("stream cleanup failed")
            finally:
                if reservation is not None:
                    reservation.release()
                post(done)

    # The worker owns cleanup even if sending response headers fails before
    # iteration starts. Daemon threads cannot hold service shutdown hostage.
    context = copy_context()
    try:
        threading.Thread(target=context.run, args=(drive,), name="ndjson-stream", daemon=True).start()
    except BaseException:
        try:
            gen.close()
        finally:
            try:
                if cleanup is not None:
                    cleanup()
            finally:
                if reservation is not None:
                    reservation.release()
        raise

    async def forward() -> AsyncIterator[bytes]:
        first = True
        try:
            while True:
                item = await queue.get()
                if item is done:
                    break
                if sse:
                    yield openai_audio.sse_frame(item, first)
                    if item["type"] == "segment":
                        first = False
                else:
                    yield (json.dumps(item) + "\n").encode("utf-8")
        finally:
            cancel_event.set()

    return forward()


def _stream_error_line(exc: Exception) -> dict:
    """The terminal NDJSON error line, carrying the code and HTTP status the
    JSON route would have answered with, so the client can tell a 4xx from a
    5xx instead of reporting every mid-stream failure as an upstream outage."""
    mapped = _map_transcription_error(exc)
    return {
        "type": "error",
        "error": str(exc) or type(exc).__name__,
        "code": mapped.detail["code"],
        "status": mapped.status_code,
    }


async def _model_download_stream(operation: ModelDownload) -> AsyncIterator[bytes]:
    sequence = 0
    while True:
        sequence, events, finished = operation.events_after(sequence)
        for event in events:
            yield (json.dumps(event) + "\n").encode("utf-8")
        if finished:
            return
        await asyncio.sleep(0.25)


@app.post("/models/download")
def models_download(
    request: ModelDownloadRequest,
    _auth: None = Depends(require_token),
) -> StreamingResponse:
    """Start or join a download and stream progress in the original NDJSON format."""
    try:
        operation = start_model_download(request.model)
    except UnknownModelError as exc:
        raise HTTPException(
            status_code=400,
            detail={"code": "unknown_model", "model": request.model, "message": str(exc)},
        ) from exc

    return StreamingResponse(
        _model_download_stream(operation),
        media_type="application/x-ndjson",
        headers={"X-Model-Download-Id": operation.id},
    )


@app.get("/models/download/{operation_id}")
def model_download_status(operation_id: str, _auth: None = Depends(require_token)) -> dict:
    status = find_model_download(operation_id)
    if status is None:
        raise HTTPException(status_code=404, detail={"code": "model_download_not_found"})
    return status


@app.post("/models/download/{operation_id}/cancel")
def models_download_cancel(operation_id: str, _auth: None = Depends(require_token)) -> dict:
    status = cancel_model_download(operation_id)
    if status is None:
        raise HTTPException(status_code=404, detail={"code": "model_download_not_found"})
    return status


@app.delete("/models/{model}")
def models_delete(model: str, _auth: None = Depends(require_token)) -> dict:
    """Delete a cached model snapshot. 400 unknown id, 404 if not present.

    A resident instance is unloaded first so its VRAM is freed and, on Windows,
    the weight files are no longer locked by the loaded model."""
    try:
        normalize_model(model)
        unload_model(model)
        return delete_model(model)
    except UnknownModelError as exc:
        raise HTTPException(
            status_code=400,
            detail={"code": "unknown_model", "model": model, "message": str(exc)},
        ) from exc
    except ModelNotDownloadedError as exc:
        raise HTTPException(
            status_code=404,
            detail={"code": "model_not_downloaded", "model": exc.model},
        ) from exc
    except ModelDownloadInProgressError as exc:
        raise HTTPException(
            status_code=409, detail={"code": "model_download_in_progress", "model": exc.model, "message": str(exc)}
        ) from exc
    except ModelInUseError as exc:
        raise HTTPException(status_code=409, detail={"code": "model_in_use", "model": exc.model}) from exc
    except OSError as exc:
        # Deletion failed for real (e.g. a Windows file lock from a loaded model).
        # Surface it instead of reporting a phantom success.
        raise HTTPException(
            status_code=500,
            detail={"code": "delete_failed", "model": model, "message": str(exc)},
        ) from exc


def _preflight_code(model_safe: bool, model_code: str, ffmpeg_ok: bool, disk_safety: dict) -> str:
    """The first blocker, else the first fail-open warning (``*_unknown``), else ``ok``.

    The unknown codes ride along with ``safe=True`` so the UI can warn that a
    reading was unavailable instead of reporting a clean bill of health.
    """
    if not model_safe:
        return model_code
    if not ffmpeg_ok:
        return "ffmpeg_missing"
    if not disk_safety["safe"]:
        return disk_safety["code"]
    if model_code != "ok":
        return model_code
    return disk_safety["code"]


def _free_vram_for_next_load() -> int | None:
    """Free VRAM plus what the resident model holds: loading the next model
    reuses or evicts it, so its footprint is available either way."""
    return effective_free_vram_mb(total_free_vram_mb(), resident_cuda_model_id())


def _assert_model_usable(request: TranscribeRequest) -> None:
    """The model must accept the language, be downloaded and have a working
    engine, checked before any stream opens so the client gets a real HTTP
    status. Never silently auto-download: a known model that is not present in
    the cache is refused with 409 here (first defence); loading later also
    forces local_files_only=True (second defence) so faster-whisper cannot
    reach the network either."""
    try:
        assert_language_supported(request)
        assert_model_downloaded(request.model)
        assert_engine_available(request.model)
    except (LanguageNotSupportedError, ModelNotDownloadedError, EngineUnavailableError) as exc:
        raise _map_transcription_error(exc) from exc


def parse_upload_request(request_json: str, input_path: str) -> TranscribeRequest:
    """Build a TranscribeRequest from the multipart ``request`` JSON field.

    The upload protocol omits ``input_path`` (the client has no server path), so
    we inject the saved temp path. Bad JSON or schema violations become 400 so
    the client gets a clean error before any heavy work starts.
    """
    try:
        data = json.loads(request_json)
        if not isinstance(data, dict):
            raise ValueError("request must be a JSON object")
    except (json.JSONDecodeError, ValueError) as exc:
        raise HTTPException(
            status_code=400,
            detail={"code": "bad_request", "message": f"Invalid request JSON: {exc}"},
        ) from exc
    data["input_path"] = input_path
    try:
        return TranscribeRequest(**data)
    except ValidationError as exc:
        errors = exc.errors(include_input=False, include_context=False, include_url=False)
        message = "Invalid transcribe request"
        if any(error["loc"] == ("advanced_options", "beam_size") for error in errors):
            message = f"Beam size must be an integer from 1 to {max_beam_size()}"
        raise HTTPException(
            status_code=400,
            detail={"code": "bad_request", "message": message, "errors": errors},
        ) from exc


def validate_upload_request(request: TranscribeRequest, upload_size_mb: int, scratch_dir: Path) -> None:
    """Resource gate before transcription: verifies ffmpeg, model RAM/VRAM
    safety, disk headroom for the upload + output, and that the model is already
    downloaded (409, never auto-download)."""
    ffmpeg_ok = ffmpeg_available()
    on_gpu = effective_device(request.device) == "cuda"
    if on_gpu:
        gpu_safety = evaluate_gpu_safety(request.model, _free_vram_for_next_load())
        model_safe, model_code, suggested = gpu_safety["safe"], gpu_safety["code"], gpu_safety["suggested_model"]
        avail_ram = _free_vram_for_next_load() or 0
        req_ram = gpu_safety["required_vram_mb"]
    else:
        safety = evaluate_model_safety(request.model, available_ram_mb())
        model_safe, model_code, suggested = safety["safe"], safety["code"], safety["suggested_model"]
        avail_ram = safety["available_ram_mb"]
        req_ram = safety["required_ram_mb"]

    # The upload already sits in scratch_dir, so free space has dropped by its
    # size; add it back so the rule judges the headroom before the upload. An
    # unknown reading stays unknown, so the gate fails open as it does for RAM.
    free_mb = disk_free_mb(scratch_dir)
    if free_mb != DISK_FREE_UNKNOWN:
        free_mb += upload_size_mb
    disk_safety = evaluate_disk_safety(upload_size_mb, free_mb)
    safe = bool(model_safe and ffmpeg_ok and disk_safety["safe"])
    code = _preflight_code(model_safe, model_code, ffmpeg_ok, disk_safety)

    if not safe and not (ALLOW_UNSAFE or request.allow_unsafe):
        raise HTTPException(
            status_code=422,
            detail={
                "code": code,
                "message": f"Transcription preflight failed: {code}",
                "availableRamMb": avail_ram,
                "requiredRamMb": req_ram,
                "suggestedModel": suggested,
            },
        )

    _assert_model_usable(request)


# Characters NTFS refuses in a file name (':' would also open an alternate data
# stream), plus control characters, and the Win32 device names that refer to a
# device whatever extension follows them.
_WINDOWS_RESERVED_CHARS = re.compile(r'[<>:"|?*\x00-\x1f]')
_WINDOWS_DEVICE_NAMES = frozenset(
    {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}
)


def _upload_basename(filename: str | None) -> str:
    """Basename of a client-supplied filename, safe to create under the temp dir
    on any server OS. Only the temp copy uses it, so it need not match the
    original name exactly.

    Clients send whatever their OS calls the file, so strip both separator
    styles here rather than trusting ``Path.name`` on the server's platform.
    """
    name = (filename or "").replace("\\", "/").rsplit("/", 1)[-1].replace("\0", "").strip()
    if name in (".", ".."):
        raise HTTPException(
            status_code=400,
            detail={"code": "bad_request", "message": f"Unusable upload filename: {filename!r}"},
        )
    # Win32 silently drops trailing dots and spaces.
    name = _WINDOWS_RESERVED_CHARS.sub("_", name).rstrip(". ")
    if not name:
        return "upload.bin"
    if name.split(".", 1)[0].upper() in _WINDOWS_DEVICE_NAMES:
        name = f"_{name}"
    return name


def _save_upload(file: UploadFile, dest_dir: Path, update_digest: Callable[[bytes], None] | None = None) -> Path:
    """Persist the uploaded stream to a real temp file ffmpeg can read."""
    dest = dest_dir / _upload_basename(file.filename)
    with dest.open("wb") as out:
        while chunk := file.file.read(1024 * 1024):
            out.write(chunk)
            if update_digest:
                update_digest(chunk)
    return dest


def _map_transcription_error(exc: Exception) -> HTTPException:
    """Translate a transcription exception to the HTTP error every transcribe
    endpoint surfaces."""
    if isinstance(exc, (ModelWeightsMissingError, ModelNotDownloadedError)):
        return HTTPException(status_code=409, detail={"code": "model_not_downloaded", "model": exc.model})
    if isinstance(exc, AudioStreamSelectionError):
        return HTTPException(status_code=400, detail={"code": "invalid_audio_stream", "message": str(exc)})
    if isinstance(exc, (CudaUnavailableError, InvalidComputeTypeError)):
        return HTTPException(status_code=400, detail={"code": "invalid_device", "message": str(exc)})
    if isinstance(exc, LanguageNotSupportedError):
        return HTTPException(
            status_code=400,
            detail={
                "code": "language_not_supported",
                "message": str(exc),
                "model": exc.model,
                "language": exc.language,
            },
        )
    if isinstance(exc, EngineUnavailableError):
        return HTTPException(
            status_code=400,
            detail={"code": "engine_unavailable", "message": str(exc), "model": exc.model},
        )
    if isinstance(exc, CudaOutOfMemoryError):
        return HTTPException(
            status_code=507,
            detail={"code": "cuda_out_of_memory", "message": str(exc), "suggestedModel": "small"},
        )
    return HTTPException(status_code=500, detail={"code": "transcription_failed", "message": str(exc)})


@app.post("/transcribe/upload", response_model=UploadTranscribeResponse)
async def transcribe_upload(
    file: UploadFile = File(...),
    request: str = Form(...),
    _auth: None = Depends(require_token),
) -> UploadTranscribeResponse:
    """Transcribe uploaded media and return the subtitle content."""
    return UploadTranscribeResponse(**await run_blocking(_transcribe_upload, file, request))


def _prepare_upload(
    file: UploadFile, request: str | OpenAIRequest, tmp_dir: Path
) -> tuple[Path, TranscribeRequest, dict, str]:
    digest = hashlib.sha256()
    started = time.monotonic()
    saved = _save_upload(file, tmp_dir, digest.update)
    timings = {"uploadSave": elapsed_ms(started)}
    started = time.monotonic()
    parsed = (
        parse_upload_request(request, str(saved))
        if isinstance(request, str)
        else request.model_copy(update={"input_path": str(saved)})
    )
    validate_upload_request(parsed, saved.stat().st_size // (1024 * 1024), tmp_dir)
    timings["backendPreflight"] = elapsed_ms(started)
    return saved, parsed, timings, digest.hexdigest()


def _transcribe_upload(file: UploadFile, request: str | OpenAIRequest) -> dict:
    with tempfile.TemporaryDirectory(prefix="subsmelt-upload-") as tmp:
        saved, parsed, timings, digest = _prepare_upload(file, request, Path(tmp))
        try:
            if USE_FAKE_TRANSCRIBE:
                return fake_transcribe_for_tests(saved, parsed)
            return run_transcription(parsed, saved, input_digest=digest, initial_timings=timings)
        except Exception as exc:
            raise _map_transcription_error(exc) from exc


def _upload_stream_response(
    saved: Path,
    parsed: TranscribeRequest,
    tmp_ctx: tempfile.TemporaryDirectory,
    timings: dict[str, int],
    input_digest: str | None = None,
) -> StreamingResponse:
    """Stream an upload-mode transcription; ``tmp_ctx`` is removed when it ends,
    including on a client disconnect."""
    cancel_event = threading.Event()
    if USE_FAKE_TRANSCRIBE:
        gen = fake_transcribe_streaming_for_tests(saved, parsed, cancel_event.is_set)
    else:
        gen = run_transcription_streaming(
            parsed,
            saved,
            cancel_event.is_set,
            input_digest=input_digest,
            initial_timings=timings,
        )
    sse = isinstance(parsed, OpenAIRequest)
    stream = _event_stream(gen, cancel_event, cleanup=tmp_ctx.cleanup, sse=sse)
    headers = {"Server-Timing": f"preflight;dur={timings['backendPreflight']}, save;dur={timings.get('uploadSave', 0)}"}
    headers.update({"Cache-Control": "no-store", "X-Accel-Buffering": "no"})
    media_type = "text/event-stream" if sse else "application/x-ndjson"
    return _TranscriptionStreamResponse(stream, cancel_event, headers=headers, media_type=media_type)


@app.post("/transcribe/upload/stream")
async def transcribe_upload_stream(
    file: UploadFile = File(...),
    request: str = Form(...),
    _auth: None = Depends(require_token),
) -> StreamingResponse:
    """Streaming upload transport: NDJSON progress and previews, then a terminal result.

    Validation (400/409/422) happens BEFORE the stream opens. The uploaded media
    is saved to a temp dir that is removed when the stream finishes — including on
    client disconnect (cooperative cancel).
    """
    return await _stream_upload(file, request)


async def _stream_upload(file: UploadFile, request: str | OpenAIRequest) -> StreamingResponse:
    tmp_ctx = tempfile.TemporaryDirectory(prefix="subsmelt-upload-")
    try:
        saved, parsed, timings, digest = await run_blocking(_prepare_upload, file, request, Path(tmp_ctx.name))
    except BaseException:
        tmp_ctx.cleanup()
        raise
    return _upload_stream_response(saved, parsed, tmp_ctx, timings, digest)


@app.get("/v1/models")
def openai_models(_auth: None = Depends(require_token)) -> dict:
    """List installed speech models without disclosing host paths."""
    return openai_audio.model_list()


@app.post("/v1/audio/transcriptions")
@app.post("/v1/audio/translations")
async def openai_speech(
    request: Request,
    file: UploadFile = File(...),
    model: str = Form(...),
    _auth: None = Depends(require_token),
) -> Response:
    """Transcribe audio or translate it to English with a local model."""
    if file.size == 0:
        raise HTTPException(400, {"message": "The audio file is empty.", "param": "file"})
    parsed = await run_blocking(
        openai_audio.parse_form, await request.form(), request.url.path.endswith("/translations")
    )
    if parsed.stream:
        return await _stream_upload(file, parsed)

    def recognize() -> Response:
        return openai_audio.response(parsed, _transcribe_upload(file, parsed))

    return await run_blocking(recognize)
