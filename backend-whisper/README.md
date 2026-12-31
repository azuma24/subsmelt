# SubSmelt Whisper backend

The Whisper backend is the speech-to-text service that SubSmelt calls. SubSmelt uploads each video or its packed audio, and the backend returns the subtitle text. The two never share a folder, so the backend can run on any machine that SubSmelt can reach.

The backend runs three engines: faster-whisper, NVIDIA Nemotron through the bundled `nemo-speech`, and whisper.cpp on a Mac.

## Install it

Install a released build:

- Windows: `SubSmeltWhisperBackend-Setup-<version>.exe`. See [packaging/windows/README.md](packaging/windows/README.md).
- Apple Silicon: `subsmelt-whisper-macos-arm64-<version>.zip`. See [packaging/macos/README.md](packaging/macos/README.md).

Both installers print the backend URL and a token. Enter them in SubSmelt under **Settings → Speech to Text**.

The Docker image and desktop builds include a Rust extension for aligning measured words and splitting long cues. Source installations use the Python implementation when the extension is missing. To enable it from source, install Rust and run `python native/build.py` from this directory before starting the backend.

Set `SUBSMELT_NATIVE=off` to force Python or `SUBSMELT_NATIVE=required` to fail at startup if the extension cannot load.

To run from source, install `requirements.txt` into a Python 3.13 environment and start the server from this directory:

```bash
uvicorn app.main:app --host 0.0.0.0 --port 8001
```

## Endpoints

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | open | Readiness, capabilities, RAM, ffmpeg, and the selected model's cache state. `?model=<id>` selects the model. |
| `GET /version` | open | Backend version and transport modes. |
| `GET /logs` | token, or a loopback caller | Recent server log lines. |
| `GET /models` | token | Every model with its download state. |
| `POST /models/download` | token | Start a model download. Streams NDJSON progress. |
| `GET /models/download/{id}` | token | State of one download. |
| `POST /models/download/{id}/cancel` | token | Cancel one download. |
| `DELETE /models/{model}` | token | Delete a downloaded model. |
| `POST /transcribe/upload` | token | Transcribe an uploaded file and return the subtitle in one JSON response. |
| `POST /transcribe/upload/stream` | token | Stream NDJSON progress and provisional text before the final `result` or `error`. |
| `GET /v1/models` | token | List installed, available speech models and the `whisper-1` alias when available. |
| `POST /v1/audio/transcriptions` | token | Transcribe an uploaded file in its original language. |
| `POST /v1/audio/translations` | token | Translate speech into English with a multilingual Whisper model. |

Both `/transcribe/upload` routes take a multipart form with two fields. `file` holds the media. `request` holds a JSON object with `model`, `language`, `output_format` (`srt`, `vtt`, `txt`, or `ass`), `device`, `compute_type`, `use_vad`, `audio_stream_index`, `subtitle_quality`, `advanced_options`, `chinese_script`, `force_recognition`, and `allow_unsafe`.

Before any work starts, a transcription request is refused with:

- 400 `bad_request` when the `request` JSON is invalid.
- 409 `model_not_downloaded` when the model is not downloaded. The backend never downloads a model on its own.
- 422 `insufficient_ram`, `insufficient_vram`, `insufficient_disk`, or `ffmpeg_missing` when the host cannot run the job. `allow_unsafe: true` skips this check. A reading the backend cannot take, such as free disk space on an unreadable mount, does not refuse the job.

## Live text

When `GET /health` reports `capabilities.liveText`, the native upload stream sends provisional `segment` events with times in seconds. A typical line looks like this.

```json
{"type":"segment","start":1.2,"end":3.4,"text":"The first line of speech."}
```

Faster-whisper sends each decoded segment. Nemotron sends the lines from each completed chunk. On macOS, whisper.cpp sends timestamped lines as the CLI prints them. A quiet CLI may only supply text when it finishes. Cached jobs replay their segments. This works on uploaded files and does not open a microphone.

The app keeps only the latest preview per active file in memory for **Transcribe** and **Library**. Timings, line breaks and spelling can change during processing. Use the terminal `result` to write subtitles. Clients can ignore any event type they do not recognize.

## OpenAI-compatible speech API

When `capabilities.openaiAudio` is true, set your client's base URL to the speech server with a `/v1` suffix, such as `http://127.0.0.1:8001/v1`. Use the SubSmelt backend token as the API key. Recognition runs on that host. No OpenAI account is needed.

```bash
curl --fail-with-body http://127.0.0.1:8001/v1/audio/transcriptions \
  -H "Authorization: Bearer $SUBSMELT_WHISPER_TOKEN" \
  -F file=@clip.wav -F model=whisper-1 -F response_format=verbose_json \
  -F 'timestamp_granularities[]=word'
```

Upload `file` and `model` as multipart fields. Download the model in SubSmelt first. Choose an ID from `GET /v1/models`, or use `whisper-1` to select `small` when installed, then the first available model in catalog order. Set `SUBSMELT_WHISPER_OPENAI_MODEL` to pin the alias to a managed model ID. A missing pinned model returns HTTP 409. For English translation, select a multilingual faster-whisper model such as `small` or `large-v3`. Turbo, English-only, and Nemotron models reject translation.

- Omit `language` to detect speech automatically. Optional fields include `prompt`, `temperature` (0–1 for faster-whisper), and the `beam` extension. At zero, faster-whisper uses its usual low-confidence fallback.
- Choose `response_format=json` (default), `text`, `srt`, `vtt` or `verbose_json`. Verbose responses include timed segments. Add `timestamp_granularities[]=word` for measured word times. Decoder metrics such as token IDs and confidence scores are available with faster-whisper.
- For live updates use `stream=true` with JSON. The server sends SSE `transcript.text.delta` events, then `transcript.text.done` with the final text and a `[DONE]` marker. An error ends the stream without a successful final event.
- These routes share authentication, upload limits, available transcription slots, resource checks and checkpoints with the native API. Errors use the OpenAI `error` object. File paths, device overrides and `allow_unsafe` are rejected here.

## Prompt and spelling hints

`advanced_options` takes two fields that were meant to help the recognizer spell names and terms right:

| Field | Type | Applied |
| --- | --- | --- |
| `initial_prompt` | string | yes |
| `hotwords` | list of strings | no, accepted and ignored |

`hotwords` are not applied, because every way of applying them lost speech. On faster-whisper `small` (CPU, int8), faster-whisper's own hotword option adds them to every 30-second window's prompt, and within 80 tokens they still dropped a 30-second window of 220 and 300 wpm English. Put in a 60-token initial prompt instead, the same terms lost one or two windows of 300 wpm English in 5 of 16 runs, against 2 of 12 runs without hints. A misspelled name is better than lost speech.

The backend turns control characters in `initial_prompt` other than tab and line breaks, such as NUL, into spaces, and drops lone surrogates. Otherwise the prompt reaches the engine as sent, whitespace included, with no length limit:

- faster-whisper gets it as `initial_prompt`.
- whisper.cpp gets it as `--prompt`.
- Nemotron ignores both.

Each entry in `capabilities.modelInfo` and in `GET /models` has `supports.prompt` and `supports.hotwords`. `supports.hotwords` is false for every model.

## Authentication

Set a token to protect every route marked "token" above. Clients send it as `Authorization: Bearer <token>` or `X-Subsmelt-Token: <token>`. `/health` stays open and reports `capabilities.authRequired` and, when a token was sent, `tokenAccepted`.

The backend reads the token from the first of these that is set:

1. `SUBSMELT_WHISPER_TOKEN`, the token itself.
2. `SUBSMELT_WHISPER_TOKEN_FILE`, the path of a file that holds the token. The file must be a regular file of at most 16 KiB with one nonempty UTF-8 line. If the file is unusable, the server does not start.
3. `token` in the launcher's `config.json`, which the Windows and macOS installers write.

Use HTTPS through a reverse proxy when the network is not trusted.

## Request limits

By default, one transcription runs at a time. A request that arrives while all slots are busy gets HTTP 503 with a `Retry-After` header and this body:

```json
{"detail":{"code":"backend_busy","message":"Whisper backend is busy; retry after the current transcription finishes"}}
```

The backend has no queue. Health, logs, and model management stay available while a transcription runs. An upload holds its slot from its first byte until its temporary files are deleted, also when the client disconnects. An upload that sends nothing for two minutes is stopped with 400, so a client that lost its network cannot hold the slot.

| Environment variable | Default | Meaning |
| --- | --- | --- |
| `SUBSMELT_WHISPER_MAX_ACTIVE_TRANSCRIPTIONS` | `1` | Transcriptions that run at once |
| `SUBSMELT_WHISPER_BUSY_RETRY_AFTER_SECONDS` | `5` | The `Retry-After` value on a busy response |
| `SUBSMELT_WHISPER_MAX_JSON_BYTES` | `1048576` | Largest JSON body on a protected route |
| `SUBSMELT_WHISPER_MAX_UPLOAD_MB` | `5120` | Largest upload in MiB, multipart overhead included |
| `SUBSMELT_WHISPER_CPU_THREADS` | engine default | CPU threads per faster-whisper worker or whisper.cpp process. Nemotron manages its own threads. |
| `SUBSMELT_WHISPER_MAX_BEAM_SIZE` | `10` | Largest accepted `advanced_options.beam_size` on native uploads or `beam` on the speech API. |

Each limit must be a positive integer. An invalid value stops startup with an error that names the variable. Run one server process per GPU, because each process has its own limit and its own model cache.

Set these variables on the speech server and restart it. `GET /health` reports `capabilities.cpuThreads` (`null` for the engine default) and `capabilities.maxBeamSize`. When the client omits the beam size, the server uses 5 or the configured limit, whichever is smaller. An explicit value outside the allowed range returns HTTP 400 even when other safety checks are disabled.

The backend checks the token before it reads a body. An oversized JSON body gets 413 `json_too_large`, and an oversized upload gets 413 `upload_too_large`.

## Recognition checkpoints

The backend saves the raw recognition output, detected language, word timings and available decoder measurements before it renders subtitles. A retry with the same media, model, and recognition options reuses it, even when the subtitle format changed. Speech translation has a separate checkpoint. Set `force_recognition: true` in a native request to recognize again.

Checkpoints live in `subsmelt-transcripts` under the model cache. Set `SUBSMELT_WHISPER_CHECKPOINT_DIR` to use another directory, or `SUBSMELT_WHISPER_CHECKPOINTS=0` to turn them off. The backend ignores entries older than 30 days and keeps at most 128 entries and 256 MiB.

## Audio tracks

Set `audio_stream_index` to the FFprobe index of the audio track to transcribe. The backend keeps the track's offset from the start of the media. SubSmelt can instead pack the chosen track into 16 kHz mono FLAC before upload.

To compare both payloads on the same backend, run this from the repository root:

```bash
npx tsx scripts/benchmark-transcription.ts http://localhost:8001 /path/to/Movie.mkv --audio-stream 2 --rounds 2
```

Set `WHISPER_BACKEND_TOKEN` when the backend requires a token. The script forces recognition on each run and reports bytes, phase times, audio duration, and whether the subtitles match.

## Test without a model

Set `SUBSMELT_WHISPER_FAKE=1` to answer every transcription with two fixed cues instead of running a model. Use it to check the connection from SubSmelt without downloading weights. The model download check still applies, so download `tiny` first.
