# SubSmelt

**Self-hosted subtitle translator for your media library.**

Point SubSmelt at your media folders and it translates every subtitle file into
any number of languages, with an LLM on your own hardware or a cloud API key.
Nothing leaves your network unless you choose a cloud provider.

Current release: **1.0.2** · [Changelog](CHANGELOG.md) ·
[Downloads](https://github.com/azuma24/subsmelt/releases)

## Quick start

```yaml
services:
  subsmelt:
    image: ghcr.io/azuma24/subsmelt:latest   # or pin: ghcr.io/azuma24/subsmelt:1.0.2
    container_name: subsmelt
    init: true
    ports:
      - "3000:3000"
    volumes:
      - ./config:/app/config
      - ./data:/app/data
      - /path/to/media:/media
      - ./notes:/notes                       # YouTube notes; create ./notes first
    environment:
      - TZ=America/New_York
    restart: unless-stopped
```

Start it with `docker compose up -d` and open `http://YOUR-HOST:3000`. Mount as
many media folders under `/media` as you like; SubSmelt scans it recursively.
YouTube downloads go into a folder under `/media`, and notes go to `/notes`.
`init: true` lets `docker stop` end SubSmelt at once. Without it Docker waits
out its stop timeout, 10 seconds by default, and then kills the process.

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

Use **Find embedded tracks** in a Library video's panel to import a text
subtitle from MKV or MP4 as a sidecar. A finished translation's preview offers
a bilingual SRT download when its cues start where the source cues do.
Publishing an imported sidecar requires hard-link support on the media filesystem.
See [caption-first scans](docs/library-subtitle-intake.md) and
[processing workflows and JSON automation](docs/processing-workflows.md).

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

Videos with no subtitles can be transcribed by a Whisper backend: faster-whisper,
NVIDIA Nemotron, and whisper.cpp on a Mac. Download models from **Settings →
Speech-to-text models**, then set **Backend URL** and **Backend token** on the
same page.

| Where it runs | How |
|---|---|
| Windows PC (NVIDIA GPU or CPU) | `SubSmeltWhisperBackend-Setup-<version>.exe` from [Releases](https://github.com/azuma24/subsmelt/releases). Runs as you, starts at sign-in, no admin prompts. [Details](backend-whisper/packaging/windows/README.md) |
| Mac (Apple Silicon) | `subsmelt-whisper-macos-arm64-<version>.zip` from [Releases](https://github.com/azuma24/subsmelt/releases). [Details](backend-whisper/packaging/macos/README.md) |

## Security

- **SubSmelt has no login and listens on all interfaces.** Keep it on a trusted
  network, or put it behind a reverse proxy with authentication.
- **SubSmelt answers only to IP addresses and `localhost` by default.** A request
  for any other host name gets 403, so a web page cannot point its own name at
  SubSmelt (DNS rebinding). To open SubSmelt by a name, such as a reverse proxy
  host or `nas.local`, set `SUBSMELT_ALLOWED_HOSTS` as
  [docs/security.md](docs/security.md#host-allow-list) describes.
- **Give the Whisper backend a token** if anything you don't control can reach
  it. Generate one with **Generate** in the backend's control window (or
  `run_server --generate-token`), and enter the same value in SubSmelt.
- API keys live in plaintext in `config/config.json` and in its last 10
  versions under `config/config-backups/`; back them up somewhere private.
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
npm run dev        # API and Vite dev server
npm run lint       # Biome and TypeScript checks
npm test
npx playwright install chromium
npm run test:browser
```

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
