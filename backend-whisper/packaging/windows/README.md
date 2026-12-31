# SubSmelt Whisper Backend — Windows Build Runbook

This directory packages the existing `backend-whisper` FastAPI service into a
standalone Windows application: a PyInstaller `--onedir` bundle, an Inno Setup
installer, a per-user background backend the tray starts at sign-in, and a
system-tray controller.

> **These artifacts build and run on Windows only.** They are authored here on
> macOS/Linux but PyInstaller/Inno/`sc.exe`/`netsh` must be run on a Windows x64
> host (ideally Windows 10/11 with an NVIDIA GPU for GPU testing).

---

## Contents

| File | Purpose | Build-on-Windows? |
|---|---|---|
| `whisper-server.spec` | PyInstaller spec → `dist\whisper-server\` onedir bundle | yes |
| `../../run_server.py` | uvicorn launcher / frozen entrypoint (cross-platform) | runnable anywhere |
| `../../winservice.py` | Windows Service entry (`run_server.exe --service`), kept for installs from before 0.7.6 | imports anywhere; runs on Windows |
| `installer.iss` | Inno Setup installer (Program Files, VC++, Startup shortcut, firewall, uninstaller) | yes (ISCC.exe) |
| `uninstall-service.ps1` | removes the `SubSmeltWhisper` service versions before 0.7.6 installed | yes (admin) |
| `tray/whisper_tray.py` | pystray/pillow tray controller; starts the user's backend at sign-in | builds on Windows; imports anywhere |
| `tray/user_backend.py` | starts the backend detached and stops it with `taskkill`, as the user | imports anywhere |

`app/audio.py` was given an additive `SUBSMELT_FFMPEG` env hook so the bundled
`ffmpeg.exe` is used without relying on PATH. No other backend code changed.

---

## Prerequisites (Windows build host)

1. **Python 3.11 x64** and a Rust toolchain with the MSVC build tools.
2. Install the backend + build deps into a clean venv:

   ```bat
   cd backend-whisper
   py -3.11 -m venv .venv
   .venv\Scripts\activate
   pip install -r requirements.txt

   :: PyInstaller bundler + pywin32 for the Windows Service entry (winservice.py).
   :: Both are Windows-build-only and deliberately not in requirements.txt.
   pip install pyinstaller pywin32

   :: CUDA runtime wheels (the #1 footgun — provides cudnn_ops64_9.dll / cublas64_12.dll)
   pip install nvidia-cudnn-cu12 nvidia-cublas-cu12

   :: GPU build of CTranslate2 (faster-whisper uses CTranslate2, NOT torch).
   :: faster-whisper pulls a ctranslate2 that targets CUDA 12; verify it imports
   :: and that ctranslate2.get_cuda_device_count() works on a GPU box.
   pip install --upgrade ctranslate2

   :: uvicorn programmatic server (already via requirements.txt's uvicorn[standard])

   :: Tray-build-only extras (NOT in requirements.txt, NOT needed by the server):
   pip install pystray pillow
   ```

3. A recent **NVIDIA display driver** on any box used for GPU smoke-testing. The
   full CUDA Toolkit is **not** required — the cuDNN/cuBLAS wheels above supply
   the runtime (plan §Phase 3a). The Nemotron 3.5 ASR engine needs driver
   **R580 or newer** for GPU use (see below).

---

## Vendor files (required before building)

**Automatic (recommended):** run the fetch script — it downloads `ffmpeg.exe`
(a pinned, SHA-256 verified Gyan win64 release build), `vc_redist.x64.exe`
(Microsoft permalink) and the pinned, SHA-256 verified NeMo-Speech.cpp runtime
into `packaging\windows\vendor\`. Idempotent: each item keeps a
`vendor\<name>.version` marker and is re-fetched when the pin at the top of the
script changes; `-Force` re-downloads everything. CI runs this same script.

```powershell
pwsh packaging\windows\fetch-vendor.ps1
```

**Manual fallback:** create `packaging\windows\vendor\` and place:

| File | Where to get it | Used by |
|---|---|---|
| `ffmpeg.exe` | a static Windows build (e.g. gyan.dev / BtbN) | bundled into the onedir; launcher sets `SUBSMELT_FFMPEG` |
| `vc_redist.x64.exe` | Microsoft Visual C++ Redistributable (x64) | `installer.iss` installs it silently |
| `nemo-speech\bin\` | the `bin\` folder of `nemo-speech-0.1.0-windows-x86_64-cuda.zip` from the [NeMo-Speech.cpp v0.1.0 release](https://github.com/NVIDIA/NeMo-Speech.cpp/releases/tag/v0.1.0) | bundled as `nemo-speech\bin\` in the onedir; the service gets `SUBSMELT_NEMO_SPEECH` |
| `whisper.ico` *(optional)* | your icon | exe icon (enable the `icon=` line in the spec) |

The `vendor\` dir is gitignored — these binaries are never committed.

> If `vc_redist.x64.exe` is missing at compile time, `ISCC` errors — that is the
> intended "you forgot to drop it in" guard. `ffmpeg.exe` or `nemo-speech\bin\`
> absence only logs a note, but CI fails the build when `nemo-speech.exe` is
> missing from the bundle.

### NeMo-Speech runtime (Nemotron 3.5 ASR)

The Nemotron 3.5 ASR engine runs through `nemo-speech.exe` from
[NeMo-Speech.cpp](https://github.com/NVIDIA/NeMo-Speech.cpp) v0.1.0, not through
faster-whisper. `fetch-vendor.ps1` pins the release zip by version and SHA-256
(both at the top of the script) and throws when the hash does not match. It
copies only the zip's `bin\` folder (`nemo-speech.exe` and its DLLs, including
`cublas64_13.dll`); `include\` and `lib\` are build-time files and are dropped.

- The installed layout is
  `C:\Program Files\SubSmelt\WhisperBackend\nemo-speech\bin\nemo-speech.exe`.
- The backend looks in `<exe dir>\nemo-speech\bin\` (unless `nemo_speech`
  in `config.json` names another) and then on `PATH`.
- It is a **CUDA 13** build, so GPU use needs an NVIDIA driver **R580 or newer**.
  Whisper models keep working on older drivers.
- No model is bundled. Download Nemotron 3.5 ASR (a 742 MB GGUF) from SubSmelt ->
  Settings after install.

---

## Quickest path: one-click local build

Copy the whole repo to a Windows machine and **double-click
`packaging\windows\build-local.bat`**. It does everything below automatically:
creates a build virtualenv, installs deps + cuDNN/cuBLAS + PyInstaller, runs
`fetch-vendor.ps1`, builds the bundle, smoke-tests it, and (if Inno Setup is
installed) compiles the installer. Prereq: Python 3.10–3.13 on PATH (Inno Setup
optional — only needed for the `.exe` installer).

- **Test the server without installing:** double-click `run-built-server.bat`
  after the build, then open `http://127.0.0.1:8001/health` and `/version`.
- **Native GUI app (recommended)**. Double-click `run-gui.bat` or open the control
  window from the tray. The window uses a light theme. **Closing the window hides
  it to the system tray** (the server keeps running); the tray icon restores it
  or quits (Quit stops the server). No console window. `build-local.bat` builds
  `whisper-gui.exe`.
  The backend runs as the signed-in user: **Start** launches `run_server.exe`
  detached and windowless (it outlives the window), **Stop** ends the
  `run_server.exe` listening for it, and **Restart** does both. None of them
  asks for administrator approval. Host, port and API key are saved to
  `%LOCALAPPDATA%\SubSmelt\settings.json` and apply on the next start. An
  install that still has the `SubSmeltWhisper` service from a version before
  0.7.6 keeps the old behaviour: the buttons drive the service behind UAC.
- **Tray-only (no window):** double-click `run-tray.bat` — a tray icon with
  Start / Stop / Restart / Open health page / Open logs / Quit. `build-local.bat`
  builds `whisper-tray.exe`. Skip both extra exes with `-SkipTray`.
- **API key**. In **Setup**, press **Generate** and confirm to create a 256-bit
  key. The window keeps it masked, copies it to the clipboard, saves the connection
  settings and restarts a running backend. Paste the new key into
  **SubSmelt → Settings → Speech to Text → Backend token**. Headless installs
  use the launcher instead:

  ```
  run_server.exe --generate-token          :: print a key, change nothing
  run_server.exe --generate-token --save   :: also save it (settings.json when present, else config.json)
  run_server.exe --generate-token --save --force   :: rotate an existing key
  ```

  `--save` refuses to replace a stored token without `--force`, because
  rotating the key makes every client still using the old one fail with 401.
- **Remote/LAN access:** the server binds `0.0.0.0` by default, because SubSmelt
  normally runs in Docker or on another machine and could not reach a
  loopback-only backend. **Without `SUBSMELT_WHISPER_TOKEN` set, every host on
  your network can use the backend** — the launcher warns loudly at startup when
  it binds wide with no token. Set a token (see **API key** above, or
  `set SUBSMELT_WHISPER_TOKEN=<secret>` before launching; or
  `SUBSMELT_WHISPER_HOST=127.0.0.1` for a local-only backend), and open the
  firewall port on the private and domain profiles only:
  `netsh advfirewall firewall add rule name="SubSmelt Whisper" dir=in action=allow protocol=TCP program="C:\Program Files\SubSmelt\WhisperBackend\run_server.exe" profile=private,domain`.
- **From a terminal** you can pass flags: `build-local.bat -Run`,
  `build-local.bat -Version 1.0.0`, `build-local.bat -Clean`,
  `build-local.bat -SkipInstaller`.

## Control window

| View | Shortcut | When to use it |
|---|---|---|
| Overview | Ctrl+1 | Start or restart the server, copy the URL and token separately, and check memory, GPU and speech settings. |
| Setup | Ctrl+2 | Choose **This PC only** or **Local network**, set the port and token, and connect SubSmelt. |
| Monitor | Ctrl+3 | Read the last 500 log lines, even when the server is down. Filter by severity or turn off **Follow** to pause updates. |
| Compact view | Ctrl+4 | Keep the server controls next to another app. **Full view** restores the previous window size. |

Press F5 to refresh diagnostics, or to reread the log while in Monitor.
If the server is running, **Apply and restart** saves the edited settings and restarts it.
Until then, Overview copies the current connection and Setup lets you copy the edited token.
For a local network connection, the URL uses the PC name. If your NAS cannot resolve
the name, use the PC's LAN address with the same port.

---

## Build steps (manual)

```bat
cd backend-whisper

:: 1) Build the onedir bundle. Output: dist\whisper-server\run_server.exe
python native\build.py
pyinstaller packaging\windows\whisper-server.spec --clean --noconfirm

:: 2) Smoke-test the frozen launcher (no GPU needed; CPU mode is fine):
dist\whisper-server\run_server.exe --check
dist\whisper-server\run_server.exe --print-config

:: 3) Compile the installer (requires Inno Setup's ISCC.exe on PATH):
iscc packaging\windows\installer.iss
:: Output: packaging\windows\Output\SubSmeltWhisperBackend-Setup-<ver>.exe
```

### Output locations
- onedir bundle: `backend-whisper\dist\whisper-server\`
- installer exe: `backend-whisper\packaging\windows\Output\`

The installer stops and removes the `SubSmeltWhisper` service an older version
installed, copies the bundle to `C:\Program Files\SubSmelt\WhisperBackend`,
installs VC++, allows `run_server.exe` through the firewall (private and domain
profiles, replacing any rule of the same name), and puts the tray in the
all-users Startup folder. The tray's **Run diagnostics** checks GPU support
after setup.

### How the backend runs

- **As the signed-in user.** At sign-in the tray starts `run_server.exe`
  detached and windowless. The tray and the control window start, stop and
  restart it without administrator approval; quitting the tray leaves it
  running. It serves only while someone is signed in.
- **From the user's own folder**, `%LOCALAPPDATA%\SubSmelt`: settings, logs,
  models and media. The first start carries host, port and key over from an
  older service install's `C:\ProgramData\SubSmelt` (which is left in place),
  and a fresh install mints its own key.
- **Finish page:** starts the tray and opens the control window as the user
  who ran setup, where **Copy** puts the API key on the clipboard.

---

## Models are NOT bundled

The installer ships **zero** model weights (plan Phase 3/3a). On first use the
**model manager** downloads the chosen model (`tiny`…`large-v3-turbo`) from the
official source (`Systran/faster-whisper-*`) into the configured model dir
(`%LOCALAPPDATA%\SubSmelt\models`, exported as `HF_HOME`). The backend refuses to
transcribe with a model that isn't present and surfaces a "download first"
action — never a silent multi-GB stall.

---

## Running / verifying after install

```powershell
# the backend process and the port it listens on
Get-Process run_server
# health (replace port if you changed it)
Invoke-WebRequest http://127.0.0.1:8001/health
```

### Verify on Windows

The per-user backend cannot be exercised on macOS/Linux or on the GPU-less CI
runner, so check these by hand on a Windows box after a build:

1. Install over an older service install. Afterwards `sc query SubSmeltWhisper`
   reports error 1060 (no such service), the tray icon is showing, and the
   control window opens with the old API key and port.
2. `Invoke-WebRequest http://127.0.0.1:<port>/health` returns 200, and Task
   Manager shows `run_server.exe` running as your user, with no console window.
3. In the control window: Stop, Start, Restart and Generate work with no UAC
   prompt; after Generate, SubSmelt connects with the new key.
4. Download a model from SubSmelt: it lands in `%LOCALAPPDATA%\SubSmelt\models`.
5. `netsh advfirewall firewall show rule name="SubSmelt Whisper Backend"` shows
   one rule for `run_server.exe` with `Profiles: Domain,Private`; SubSmelt on
   another machine reaches the backend, also after changing its port.
6. Sign out and back in: the tray starts and the backend answers /health.
7. Uninstall from Apps & features: the tray and backend close, the firewall
   rule and Startup shortcut are gone; `%LOCALAPPDATA%\SubSmelt` stays.

The tray (Start / Stop / Restart backend, Open control window, Open logs, Model
manager, Open config, **Run diagnostics** → `run_server --check`) runs as the
user and needs no elevation. To run it during development:

```bat
python packaging\windows\tray\whisper_tray.py --status
python packaging\windows\tray\whisper_tray.py            # shows the tray (needs pystray+pillow)
```

---

## Configuration

The launcher (`run_server.py`) reads, in priority order, env vars then an
optional JSON config (`SUBSMELT_WHISPER_CONFIG`):

| Env var | Meaning | Default |
|---|---|---|
| `SUBSMELT_WHISPER_HOST` | bind host | `0.0.0.0` (set `127.0.0.1` for local-only) |
| `SUBSMELT_WHISPER_PORT` | bind port | `8001` |
| `SUBSMELT_WHISPER_MODEL_DIR` | model cache → `HF_HOME` | — |
| `SUBSMELT_WHISPER_TOKEN` | shared-secret bearer token (Phase 1); generate one with `run_server --generate-token` | — |
| `SUBSMELT_FFMPEG` | path to bundled `ffmpeg.exe` | `ffmpeg` on PATH |
| `SUBSMELT_NEMO_SPEECH` | path to bundled `nemo-speech.exe` (Nemotron ASR); config key `nemo_speech` | `<exe dir>\nemo-speech\bin\nemo-speech.exe`, then `nemo-speech` on PATH |
| `SUBSMELT_DATA_DIR` | data dir holding `config.json` + `logs\` | `%LOCALAPPDATA%\SubSmelt` |
| `SUBSMELT_WHISPER_CONFIG` | JSON config file | `<data dir>\config.json` |
| `SUBSMELT_WHISPER_LOG_FILE` | rotating log file (5 MB x 5) | `<data dir>\logs\whisper-server.log` |
| `SUBSMELT_WHISPER_VERSION` | version reported by `/health`; config key `version` | stamped by the installer |

### `config.json` and `settings.json`

The backend reads `%LOCALAPPDATA%\SubSmelt\config.json` (keys `model_dir`,
`ffmpeg`, `nemo_speech`, `log_file`, `version`) and
`settings.json` beside it, which holds `host`, `port` and `token` and wins for
those three keys. The control window writes only `settings.json`. Without
`ffmpeg` or `nemo_speech` keys the backend uses the copies beside
`run_server.exe`. Both files belong to the user, as does the backend.

A file that is not valid JSON stops the start: the backend names the file on
the console and in its log, exits with code 2 and changes nothing. Fix the
typo, or delete the file to start from the defaults.

A `log_file` in `config.json` is honoured only inside the data dir's `logs`
folder; anything else is logged as a warning and the default is used.

---

## CI (Phase 6) — implemented

The build runs automatically in **`.github/workflows/windows-whisper-build.yml`**
on a `windows-latest` runner. It triggers on `whisper-v*` tags (decoupled from the
Docker `v*` tags because the CUDA onedir is ~1–2 GB) and via manual
`workflow_dispatch` (with a `version` input). Steps:

1. resolve version (from the `whisper-v<ver>` tag or the dispatch input),
2. install `requirements.txt` + `nvidia-cudnn-cu12` / `nvidia-cublas-cu12` + PyInstaller + pywin32,
   all pinned to `constraints.txt` through `PIP_CONSTRAINT` (`build-local.ps1` does the same),
3. `fetch-vendor.ps1` → `vendor\ffmpeg.exe` + `vendor\vc_redist.x64.exe` +
   `vendor\nemo-speech\bin\`,
4. `pyinstaller … whisper-server.spec`, then smoke-test `run_server.exe --print-config`
   and fail if `nemo-speech\bin\nemo-speech.exe` is missing from the bundle (the
   CUDA exe is not run; the runner has no GPU), then start the frozen server, wait for
   `/health`, and transcribe a WAV with Whisper `tiny` on CPU through the bundled
   `ffmpeg.exe`,
5. `choco install innosetup`, then `ISCC /DMyAppVersion=<ver> installer.iss`,
6. upload the `Output\*.exe` installer as a build artifact, and — on a tag —
   attach it to a GitHub release.

**To cut a release:** push a tag like `whisper-v1.0.0`. **To test the build
without a release:** run the workflow manually from the Actions tab.

> Not yet in CI (future work): installing the service itself (the smoke tests run
> `run_server.exe` directly), any GPU path, and code signing of the installer.

---

## Troubleshooting

- **`cudnn_ops64_9.dll` / `cublas64_12.dll` not found** — the cuDNN/cuBLAS wheels
  weren't collected. Confirm `pip show nvidia-cudnn-cu12 nvidia-cublas-cu12`
  before building; the spec's `collect_dynamic_libs` pulls them and the launcher's
  `add_dll_directory` puts them on the search path. `run_server.exe --check`
  prints a clear CUDA probe message.
- **GPU not detected** — update the NVIDIA driver; the server falls back to CPU.
- **Nemotron shows "Runtime missing"** — check that
  `nemo-speech\bin\nemo-speech.exe` exists next to `run_server.exe` and that
  `SUBSMELT_NEMO_SPEECH` points at it (`run_server.exe --print-config` lists it
  as `nemo_speech`). For GPU speed, update the driver to R580 or newer.
- **Backend won't start** — check `%LOCALAPPDATA%\SubSmelt\logs\whisper-server.log`
  and run `run_server.exe --check` to see the startup diagnostics. Another
  program on the backend's port makes it exit at once; pick another port in
  the control window.
- **SubSmelt shows "Token rejected" or the models list fails** — the token in
  SubSmelt does not match the service's. Copy `token` from `settings.json`
  (or **Copy** in the control window) into **SubSmelt → Settings → Speech to Text → Backend token**.
