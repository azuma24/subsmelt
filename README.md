# SubSmelt

**Self-hosted subtitle translator for your media library.**

Translate subtitles into multiple languages with a local model or a cloud
provider. Open [live Preview](docs/processing-workflows.md#watch-a-translation)
to read translated lines as they arrive.

Current release [**1.1.2**](https://github.com/azuma24/subsmelt/releases/tag/v1.1.2) ·
[Docker image](https://github.com/users/azuma24/packages/container/package/subsmelt) ·
[Changelog](CHANGELOG.md) · [Update an existing installation](#update-an-existing-installation)

## Quick start

The Docker image supports Linux on amd64 and arm64. Save this example as
`compose.yaml` on your server or NAS. Replace `/path/to/media` with a writable
media folder and create the `notes` directory beside `compose.yaml`.
**SubSmelt has no login.** Restrict access to trusted devices or use an
[authenticated reverse proxy](docs/security.md#reverse-proxy).

```yaml
services:
  subsmelt:
    image: ghcr.io/azuma24/subsmelt:1.1.2
    container_name: subsmelt
    init: true
    ports:
      - "3000:3000"
    volumes:
      - ./config:/app/config
      - ./data:/app/data
      - /path/to/media:/media
      - ./notes:/notes
    environment:
      - TZ=UTC
    restart: unless-stopped
```

Run `docker compose up -d` in that directory. Open `http://YOUR-SERVER-IP:3000`
with your server's IP address. SubSmelt scans folders under `/media`
recursively. It saves YouTube downloads under `/media` and notes under `/notes`.

## Update an existing installation

Stop SubSmelt and [back up your settings and data](docs/backup-restore.md).
If you're upgrading from 1.0.4 or earlier, back up your media too. At startup,
SubSmelt removes the bracketed video ID from existing YouTube file names
and renames their subtitles, translations, and related files. See the
[upgrade notes](CHANGELOG.md#upgrading-from-104-or-earlier).

Keep your existing ports, volume mounts, and environment variables. Copy
the `image:` line from [Quick start](#quick-start) to pin the release.
To follow stable releases instead, use `ghcr.io/azuma24/subsmelt:latest`.
If you started with this repository's `docker-compose.yml`, replace
`build: .` with your chosen `image:` line to switch from a local build.

Run these commands in your existing Compose project directory.

```sh
docker compose pull subsmelt
docker compose up -d subsmelt
docker compose ps subsmelt
```

In a NAS container manager, pull the image and recreate the container with
the same settings. Wait for the container to report **healthy**, then open
**Library**. Restarting the old container alone keeps the old image.

## Using it

1. **Settings → LLM Connection**: add a local endpoint (LM Studio, Ollama,
   vLLM, GPUStack) or an OpenAI, Anthropic or Gemini key. With several
   connections, choose single, fallback or parallel. For a local model, load it
   with a context length of 16k or more.
2. **Settings → Languages**: add your target languages. Each subtitle produces
   one file per language, named with a three-letter code (`Movie.chi.srt`).
3. **Library → Scan**: **Files** shows one row per video or subtitle, with a
   chip for each language (queued, translating, done or failed) and one for
   transcription. **Transcriptions** lists speech-to-text work. Click a file to
   translate, retry or transcribe it, or select several to act on them together.
   Choose **Needs attention** to find failed jobs, open review and quality flags,
   and files waiting for a decision. Select videos to transcribe just those files.
4. Use **Settings → Sources & Monitoring → Library watcher** to detect new
   videos and subtitles with scheduled scans. Pausing it stops the scans and
   keeps their interval.

   To stop a big folder from flooding the queue, set **Hold a scan that would
   start more than** (off by default). A top-level folder that would start more
   work than that is held, and the other folders carry on. The Library lists
   held folders with **Start**, **Start all** and **Dismiss**. A new top-level
   folder over the limit asks first: new files only, follow the global
   settings, or manual only.
5. **Folder settings** (in a Library folder's header, or on its card in
   **Settings → Sources & Monitoring**) decide what runs on its own in one
   folder: follow the global settings, **New files only** (files already there
   when you choose it stay manual, and a subtitle that appears later for one of
   them does too), or **Manual only**. The same sheet sets the source subtitle
   language, what to do when a video has no subtitle, extra languages and
   subtitles without a video. Subfolders inherit what they do not set.

### Watch a translation

In **Library**, select the eye on a file's row or choose **Preview** in the
language's menu. The header shows the translated title when available and
progress such as **Translating · 342 / 1,205 lines · 28%**. Select
**Translated only** to hide pending lines. You can search and copy while
the job runs. When it finishes, you can edit and download the subtitles in
the same window.

See [live Preview and translated titles](docs/processing-workflows.md#watch-a-translation)
for the progress estimate, mobile controls, and file locations.

### Translate a YouTube playlist

In **YouTube → Add a playlist**, paste the playlist link and choose **Look up**.
Under **Keep**, choose **Video** to download the video with yt-dlp. **Audio**
also supports subtitles.

New playlists use **Translate from creator subtitles**. SubSmelt saves the
creator's subtitles as an SRT file beside the download. It prefers the spoken
language, then tries other creator uploads. It ignores automatic captions and
live chat. Whisper transcribes the audio only when no usable creator track is
available.

Under **Translate to**, choose **Add a language…** for each language you want.
For a language outside the list, choose **Other language…** and enter its name
and code, such as Cantonese (`yue`). Saving a new language here leaves it off
for library scans. Clear all selections to keep just the source.

SubSmelt detects the source language separately for each video, even when
a translation has a fixed source in Settings. All selected languages use
the same source file. Translation quality depends on your model's support
for the language pair.

Existing playlists keep their saved choices. Open **Folder settings** beside
the playlist's folder path to change them. For a finished video, choose
**Run again** to add missing translations. SubSmelt reuses the saved source
and keeps existing translations.

### More tools

**Subtitles inside videos**: SubSmelt reads the text subtitles in MKV, MP4 and
MOV files. A subtitle already in your language is saved beside the video
without using the LLM or a GPU, and any other can be translated in place of
running speech-to-text. Open a video's panel to pick a track yourself, or use
**Extract subtitles…** on a folder, a selection or the whole library. The
video is never changed. Image-based subtitles need OCR and are skipped. See
[Subtitles inside videos](docs/library-subtitle-intake.md#subtitles-inside-videos).

See also [caption-first scans](docs/library-subtitle-intake.md) and
[JSON automation](docs/processing-workflows.md#json-automation).

Also built in: **Corrections** for terms that keep coming out wrong, such as a
brand Whisper mishears, fixed before and after translation in the folders you
choose ([docs/subtitle-corrections.md](docs/subtitle-corrections.md)), the **Convert** page for single files (`.srt`, `.vtt`, `.ass`,
`.ssa`), opt-in **quality checks** that flag and fix too-fast, overlapping and
over-long subtitle lines, an opt-in **translation review** that flags (and can
fix) lines whose translation says something the source does not, **YouTube**
playlists saved as Markdown notes that you can share with a knowledge base such
as an Obsidian vault or an MCP server
([how other tools read them](docs/second-brain.md)), token usage and cost in
**Settings → Usage**, and 10 interface languages. Why an LLM instead of a
translation engine: [docs/why-llm-translation.md](docs/why-llm-translation.md).

## Speech to text (optional)

In **Settings → Speech-to-text**, choose **Subsmelt**, **Scribecrate** or
**Lemonade** under **Speech to Text Backend**. You can save and test each
connection. Select **Use Subsmelt**, **Use Scribecrate** or **Use Lemonade** to
switch. Running jobs finish on their original service. Queued jobs and retries use the active service.

SubSmelt defaults to its own [Whisper backend 1.1.2][whisper]. It supports faster-whisper,
NVIDIA Nemotron, and whisper.cpp on a Mac. Download models from **Settings →
Speech-to-text models**, then set **Backend URL** and **Backend token** on the
same page.

With version 1.1.2 of the app and the backend, **Transcribe** and the
selected video in **Library** show the latest line while a file is being
recognized. Only the final result is saved as subtitles. Older backends still
show progress. The [backend guide](backend-whisper/README.md) covers CPU
threads, beam limits, and the local OpenAI-compatible speech API.

SubSmelt wraps long lines in new SRT and VTT transcripts using the spoken
language, including when Whisper detects it automatically. For a second pass
on recognition errors, turn on **Settings → Translation Engine → Advanced →
Transcript cleanup**. This optional step runs before translation. If a request
is too large, SubSmelt tries smaller batches. It saves progress and applies
edits only after all batches succeed. When a job requests both a note and a
translation, it saves the note before cleanup.

| Where it runs | How |
|---|---|
| Windows PC (NVIDIA GPU or CPU) | Download the [Windows installer][whisper]. It runs as you and starts at sign-in. [Windows setup](backend-whisper/packaging/windows/README.md) |
| Mac (Apple Silicon) | Download the [macOS arm64 zip][whisper]. [Mac setup](backend-whisper/packaging/macos/README.md) |

[whisper]: https://github.com/azuma24/subsmelt/releases/tag/whisper-v1.1.2

### Connect to ScribeCrate

1. Run [ScribeCrate](https://github.com/hwdsl2/scribecrate) on a host the SubSmelt server can reach. Set `WHISPER_MODEL` there and leave `WHISPER_LANGUAGE=auto` for automatic language detection.
2. In **Settings → Speech-to-text**, open the **Scribecrate** tab. Enter the server base URL, such as `http://scribecrate:9000` on a shared Docker network. Use HTTPS across untrusted networks. Enter the server's `WHISPER_API_KEY` in **Backend token** if configured.
3. Choose **Test speech-to-text** to verify access to `/v1/models` without uploading media. Choose **Use Scribecrate**, enable speech-to-text and try a short video. A detected Japanese transcript, for example, is saved beside the video as `Video.jpn.srt`.

Opening a tab leaves the active service unchanged. Each tab remembers its own URL and token. **Test speech-to-text** checks the saved server and shows the model reported by ScribeCrate. The language and GPU scheduling settings apply to every service.

**Recognition settings** apply to new ScribeCrate requests. Leave **Beam size** blank for the server default (the usual request limit is 10). Use **Temperature** 0 for deterministic decoding, add names or vocabulary to **Initial prompt**, and enable **Word timestamps** to trim silence when word timings match the segment text. The prompt is sent with the audio and saved in local job history for retries. Model selection, hardware and speaker detection are configured on the ScribeCrate host.

SubSmelt uses the same service for queued work and YouTube videos that need transcription. Creator captions still take priority when enabled. Translation and corrections stay in SubSmelt. Manage the model, device and logs on the ScribeCrate host.

With **Upload audio only** enabled, or when you select a track, SubSmelt uses local FFmpeg to send mono FLAC. If extraction fails, the job stops. Turning off audio-only mode can send the full video. Check `WHISPER_MAX_UPLOAD_MB` and reverse proxy limits if uploads return HTTP 413. Timed segments arrive together when recognition finishes, so there is no live percentage from the server.

### Connect to Lemonade

[Lemonade](https://lemonade-server.ai) runs whisper.cpp on AMD GPUs, such as Strix Halo.

1. Run Lemonade on an address the SubSmelt server can reach.
2. In **Settings → Speech-to-text**, open the **Lemonade** tab. Enter the server URL, such as `http://192.168.1.10:13305`, and the API key if you set one.
3. Choose **Test speech-to-text**, pick a Whisper size under **Model**, then choose **Use Lemonade**. The default, `Whisper-Large-v3`, is the most accurate across languages; `Whisper-Large-v3-Turbo` is faster and best for English. If the server doesn't have the model, choose **Download** to fetch it with progress. Otherwise Lemonade downloads it with the first video.

SubSmelt extracts the audio with local FFmpeg and never sends the video. It sends about a minute at a time, cut in pauses, because Whisper Large v3 can otherwise get stuck repeating one line for the rest of a long video. This also gives live progress. A piece that still repeats itself is tried again.

Digital silence is skipped, but background noise can still produce a line nobody said. SubSmelt asks for Traditional Chinese unless **Language** is Simplified; Whisper usually follows. Beam size, prompts and the processor cannot be set from SubSmelt. **Compare the services** in the same settings shows what each service supports.

## Security

- **SubSmelt has no login and listens on all interfaces.** Keep it on a trusted
  network, or put it behind a reverse proxy with authentication.
- **SubSmelt answers only to IP addresses and `localhost` by default.** A request
  for any other host name gets 403, so a web page cannot point its own name at
  SubSmelt (DNS rebinding). To open SubSmelt by a name, such as a reverse proxy
  host or `subs.example.com`, set `SUBSMELT_ALLOWED_HOSTS` as
  [docs/security.md](docs/security.md#host-allow-list) describes.
- **Give the Whisper backend a token** if anything you don't control can reach
  it. Generate one with **Generate** in the backend's control window (or
  `run_server --generate-token`), and enter the same value in SubSmelt.
- API keys live in plaintext in `config/config.json` and in its last 10
  versions under `config/config-backups/`. Back them up somewhere private.
- The [LLM connection you choose](docs/security.md#translation-privacy)
  receives subtitle text and media titles. Use local connections for private
  media, including any fallback connections.
- More detail, including reverse proxies and media folder checks:
  [docs/security.md](docs/security.md).

## Configuration

| Mount / variable | Default | Purpose |
|---|---|---|
| `/app/config` (`CONFIG_DIR`) | `/app/config` | `config.json`: settings and connections, plus its last 10 versions. Back it up. |
| `/app/data` (`DATA_DIR`) | `/app/data` | Database (translation languages, followed playlists, jobs), logs, queued work. Back it up too. |
| `/media` (`MEDIA_DIR`) | `/media` | Your videos and subtitles (read/write) |
| `/notes` (`NOTES_DIR`) | `/notes` | Where YouTube notes are written (read/write) |
| `TZ` | `UTC` | Timezone for logs |
| `PUID` / `PGID` | root | Run as this user so `config/` and `data/` stay editable on the host |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Web server port and bind address |
| `SUBSMELT_ALLOWED_HOSTS` | IP addresses and `localhost` | The `host:port` names SubSmelt answers to; see [docs/security.md](docs/security.md#host-allow-list) |

## Development

```bash
npm ci
npm run build:native  # optional for source installs, requires Rust 1.93 or newer
npm run dev        # API and Vite dev server
npm run lint       # Biome and TypeScript checks
npm test
npx playwright install chromium
npm run test:browser
```

The Docker images build the Rust modules automatically. For local development,
rebuild after changing Rust code. Run `npm run build:native` at the repository
root and `python native/build.py` in `backend-whisper/` using the backend's
Python environment. Both apps work without the modules. Set
`SUBSMELT_NATIVE=off` to compare the fallback paths or `SUBSMELT_NATIVE=required`
to fail at startup if a module cannot load.

The server uses Rust for standard library filename matching, large literal
correction lists, cue measurements, line wrapping and common SRT/WebVTT
parsing and conversion. Custom filename patterns, JavaScript regular expressions,
complex subtitle blocks and ASS/SSA keep their existing handlers. The Whisper
module aligns timed words and splits long segments after transcription.

Browser tests start isolated app instances with temporary state and a local model
stub. They cover saving settings, failed saves, stop/cancel, and reconnect.

The [backup and restore guide](docs/backup-restore.md) covers coherent snapshots
of application state and interrupted translation progress.

The Whisper backend is Python, in `backend-whisper/`: run
`python -m pytest tests -q` and `ruff check .` there. CI runs both suites and
builds the Docker image for amd64 and arm64. New to the code? Start with
[docs/CURRENT-STATE.md](docs/CURRENT-STATE.md); releases follow
[docs/RELEASING.md](docs/RELEASING.md).

Stack: Node.js 26, Express 5, SQLite, React 19, Vite, Tailwind CSS 4, the Vercel
AI SDK, and a Python FastAPI backend for speech to text.

## Credits

Translation engine ported from
[subtitle-translator-electron](https://github.com/gnehs/subtitle-translator-electron)
by gnehs (MIT License).
