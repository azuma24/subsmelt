# SubSmelt

**Self-hosted subtitle translator for your media library.**

Point SubSmelt at your media folders and it translates every subtitle file into
any number of languages, with an LLM on your own hardware or a cloud API key.
Nothing leaves your network unless you choose a cloud provider.

Current release: **1.0.0** · [Changelog](CHANGELOG.md) ·
[Downloads](https://github.com/azuma24/subsmelt/releases)

## Quick start

```yaml
services:
  subsmelt:
    image: ghcr.io/azuma24/subsmelt:latest   # or pin: ghcr.io/azuma24/subsmelt:1.0.0
    container_name: subsmelt
    init: true
    ports:
      - "3000:3000"
    volumes:
      - ./config:/app/config
      - ./data:/app/data
      - /path/to/media:/media
    environment:
      - TZ=America/New_York
    restart: unless-stopped
```

Start it with `docker compose up -d` and open `http://YOUR-HOST:3000`. Mount as
many media folders under `/media` as you like; SubSmelt scans it recursively.
`init: true` lets `docker stop` end SubSmelt at once. Without it Docker waits
out its stop timeout, 10 seconds by default, and then kills the process.

## Using it

1. **Settings → LLM Connection**: add a local endpoint (LM Studio, Ollama,
   vLLM, GPUStack) or an OpenAI, Anthropic or Gemini key. With several
   connections, choose single, fallback or parallel. For a local model, load it
   with a context length of 16k or more.
2. **Settings → Languages**: add your target languages. Each subtitle produces
   one file per language, named with a three-letter code (`Movie.chi.srt`).
3. **Library → Scan**: the **Jobs** view lists every translation job and the
   work not started yet; **Files** shows one row per video with a chip for each
   language. Click a file to translate, retry or transcribe it.
4. Use **Settings → Sources & Monitoring → Library watcher** to detect new
   videos and subtitles with scheduled scans. Pausing it stops the scans and
   keeps their interval.
   A top-level folder whose new translations and transcriptions, together with
   those it still has waiting to start, come to more than **Hold a scan that
   would start more than** allows (off by default; set a number to turn it on) starts none of the new ones,
   and the other folders carry on. A folder copied in over several scans is
   held once its total passes the limit. The Library
   lists the held folders, each with **Start**, plus **Start all** and
   **Dismiss**. A new top-level folder over the limit asks first: new files
   only, follow the global settings, or manual only.
5. **Folder settings** (in a Library folder's header, or on its card in
   **Settings → Sources & Monitoring**) decide what runs on its own in one
   folder: follow the global settings, **New files only** (files already there
   when you choose it stay manual, and a subtitle that appears later for one of
   them does too), or **Manual only**. The same sheet sets the source subtitle
   language, what to do when a video has no subtitle, extra languages and
   subtitles without a video. Subfolders inherit what they do not set.

Use **Find embedded tracks** in a Library video's panel to import a text
subtitle from MKV or MP4 as a sidecar. The **Jobs** preview offers bilingual
SRT downloads for completed translations with matching cues.
Publishing an imported sidecar requires hard-link support on the media filesystem.
See [caption-first scans](docs/library-subtitle-intake.md) and
[processing workflows and JSON automation](docs/processing-workflows.md).

Also built in: **Corrections** for terms that keep coming out wrong, such as a
brand Whisper mishears, fixed before and after translation in the folders you
choose ([docs/subtitle-corrections.md](docs/subtitle-corrections.md)), the **Convert** page for single files (`.srt`, `.vtt`, `.ass`,
`.ssa`), **YouTube** playlists saved as Markdown notes
([second-brain mirror](docs/second-brain.md)), token usage and cost in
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
  [Security and ingress](#security-and-ingress) describes.
- **Give the Whisper backend a token** if anything you don't control can reach
  it. Generate one with **Generate** in the backend's control window (or
  `run_server --generate-token`), and enter the same value in SubSmelt.
- API keys live in plaintext in `config/config.json`; back it up somewhere private.

## Configuration

| Mount / variable | Default | Purpose |
|---|---|---|
| `/app/config` (`CONFIG_DIR`) | `/app/config` | `config.json`: all settings. Back it up. |
| `/app/data` (`DATA_DIR`) | `/app/data` | Database, logs, queued work |
| `/media` (`MEDIA_DIR`) | `/media` | Your videos and subtitles (read/write) |
| `/notes` (`NOTES_DIR`) | `/notes` | Where YouTube notes are written (read/write) |
| `TZ` | `UTC` | Timezone for logs |
| `PUID` / `PGID` | root | Run as this user so `config/` and `data/` stay editable on the host |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Web server port and bind address |
| `SUBSMELT_ALLOWED_HOSTS` | IP addresses and `localhost` | The `host:port` names SubSmelt answers to; see [Security and ingress](#security-and-ingress) |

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

Stack: Node.js 22, Express 5, SQLite, React 19, Vite, Tailwind CSS 4, the Vercel
AI SDK, and a Python FastAPI backend for speech to text.

## Credits

Translation engine ported from
[subtitle-translator-electron](https://github.com/gnehs/subtitle-translator-electron)
by gnehs (MIT License).


## Security and ingress

SubSmelt is a single-user administration service, not a multi-user security boundary.
By default it listens on all interfaces and has **no authentication**; anyone who
can connect can read library paths, logs and job data, change settings, start
work that incurs charges, and cause the service to access configured files and
backends. Settings responses redact configured secrets, but that is not a
substitute for access control. Use only on a network where every reachable
client is trusted; LAN membership alone does not make a network trustworthy.
Do not expose the default service to the internet.

`SUBSMELT_ALLOWED_HOSTS` guards ingress. Unset, SubSmelt accepts a request only
when its HTTP Host is an IP address (IPv6 in brackets, e.g. `[::1]:3000`) or
`localhost`, on any port. Any other name gets 403 with a message that names
this variable. To open SubSmelt by a name, set the variable to a
comma-separated list of exact Host authorities, for example
`localhost:3000,192.168.1.10:3000,subs.example.com`. The list replaces the
default, so include every IP address and port you use as well. Matching is
case-insensitive, includes the port when present, and also applies to reads,
static files, SSE, and health checks. No wildcards, schemes, paths, or
forwarded host headers are accepted. A configured empty or malformed list
prevents startup. Either way this blocks browser DNS rebinding through a
name SubSmelt does not answer to, including same-origin GET requests; it
does not stop a direct client forging an allowed Host or an attacker who
controls an allowed hostname.

For authenticated remote ingress, place a TLS reverse proxy with authentication
in front of SubSmelt, preserve the original `Host` header and configure its
exact public authority in the allow-list.
Bind the backend to loopback or a private container network and firewall it so
clients cannot bypass the proxy. In Docker, `HOST=127.0.0.1` inside the container
is not accessible from a separate proxy container; use a private network instead.
The proxy must overwrite untrusted forwarding headers. This does not secure the
separate Whisper backend: isolate and authenticate it independently.

The bundled Docker health check sends an unauthenticated request to
`127.0.0.1:<PORT>`; it will fail if `SUBSMELT_ALLOWED_HOSTS` is set without
`127.0.0.1:<PORT>`. Host validation intentionally does not exempt `/api/health`.
The existing cross-site request guard blocks common browser cross-origin writes,
but is not authentication and, without a configured host allow-list, cannot
prevent DNS rebinding. Non-browser clients can forge browser headers.
Scripts that use legacy `GET /api/models` should send `X-SubSmelt-Client: cli`.
Model discovery also accepts a JSON `POST /api/models` request.

Media subfolder checks reject traversal and resolve existing symlinks (including
existing ancestors of new paths); symlinks that resolve outside the media root
or are dangling are refused. This is a point-in-time check, **not** an atomic
filesystem sandbox: a local process able to replace paths/symlinks between
validation and use can redirect later operations, and other file operations and
external downloaders are not all covered by this helper. Restrict write access to
media directories to trusted users and run the service with least filesystem
privilege. Do not mount sensitive host directories into the container.
