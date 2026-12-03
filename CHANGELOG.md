# Changelog

All notable changes to SubSmelt. The app ships as `v<version>`. When the
Whisper backend changes, its Windows installer and macOS app ship together
under `whisper-v<version>` with the same version number.

## [Unreleased]

## [0.9.16] — 2026-12-03

### Library

- A long Library list stays fast. Only the rows near the screen are drawn, for files with no job yet as well as jobs, on the desktop table, phone cards and the Files layout. With a 3,376-file Movies folder showing 1,485 videos with no subtitles, the page holds about 800 elements instead of 46,000, and switching status chips takes about 75 ms instead of 800 ms. Before, only job rows were windowed, and only on the desktop table.
- On a tablet or desktop the folder panel, the search box and the status chips stay in view while the list scrolls, just below the page header.

## [0.9.15] — 2026-12-03

### Library

- On a phone or tablet the Library no longer slides left and right or bounces while you scroll. The hidden screen-reader labels in each row stretched the page behind the list to about 164,000px, so iOS Safari scrolled the whole page as well as the list. Other pages were not affected because they have no such labels.

## [0.9.14] — 2026-12-03

### Library

- The Library opens on the **Queue** while anything is translating or waiting, and on **All** when the queue is empty. A filter you pick, All included, stays in the link, so a refresh or bookmark keeps it.
- The status chips run in the order of what needs you: Queue, Errors, Needs transcription, Not queued, Manual, Done, Skipped, All. The selected chip scrolls into view on phones, and Skipped stays while it is selected even with no skipped jobs.
- The job table keeps its Actions column in view beside the folder sidebar. The file name takes the spare width, and Target, Progress and Time appear only when the table is wide enough. Before, at 1280px the Actions column was cut off and file names showed about 12 characters.
- A status link no longer opens the Filters panel, and **Clear filters** clears only the language filter instead of also resetting the status chip.
- Each status says what it holds when empty, such as "No failed translations.", instead of "No jobs matching filter". The phone hint about sticky actions that no longer exist is gone.
- A waiting job's phone card has **Run next** (or **Move back**) instead of a second button that opened the same details. Card buttons, Clear selection, the All files breadcrumb and the Corrections Edit link are at least 44px tall.
- On a 375px phone the queue band's job lines fit: the connection name moves into the file name's tooltip, and "Analysing context…" no longer runs off the screen.

## [0.9.13] — 2026-12-03

### Automation

- **Settings → Sources & Monitoring** opens with an **Automation** card that holds everything SubSmelt does on its own: **Scan for new files** (Off, every 15 or 30 minutes, every hour, every 6 hours, or once a day), **Auto-translate new subtitles**, **When a video has no subtitle**, and the scan hold. The scan schedule used to be a minutes field inside the collapsed **File watcher** group. A schedule set to another number of minutes stays selected. The row says when the next scan runs, or that monitoring is paused.
- While SubSmelt scans on its own, the queue band at the top of the Library says so: "Watching for new files · Next scan in 12m · auto-translate on". It shows even when the queue is empty, and opens the Automation card.
- A folder's automation tag says what happens there instead of where the rule comes from: "Automation: auto-translates new subtitles" or "auto-translate off" for a folder that follows the defaults. The tag stands out when the folder translates on its own. In the Library it opens **Folder settings**. Every folder card in Settings now shows it, including folders with no settings of their own.
- API: `GET /api/watcher/status` and the `watcher:status` event include `nextScanAt`, the time of the next scheduled scan, or `null` when none is scheduled.

## [0.9.12] — 2026-12-03

### Library

- On phones, a long file name stays inside its card and ends in “…”; the status and **Transcribe** sit on their own row below. Before, the name ran under the **No subtitles** badge and past the card’s edge, at every phone width including the iPhone Pro Max and the iPhone Duo folded or open.

## [0.9.11] — 2026-12-03

### Translation

- Each LLM connection can set its own **Parallel chunks**, from 1 to 32: how many chunk requests its server gets at once. Leave it empty to use the global value. A connection still never gets more than its context window holds. The value holds wherever that server's requests are counted: a file translated on it, its share of a file split across connections, and chunks that fall back to it from another connection, which before arrived at the other connection's count.
- **Find maximum**, beside the field, tests how many requests the server handles at once. It reads the limit the server reports (SGLang, tensorfold, llama.cpp, and vLLM in dev mode), then sends 1, 2, 4, 8, 16 and 32 short test translations at once, never past that limit, and shows each step's tokens per second and median time as it finishes. It stops when more requests add less than 10% throughput, a request fails, requests take more than three times as long, or a step runs past 8 seconds, so a run takes under a minute. It recommends the lowest value within 90% of the best throughput, and **Use** puts it in the field. It refuses to start while that server is translating a job, and stops if a job starts on it. Cancel stops it at once.
- The global **Parallel chunks** setting now goes up to 32 instead of 8.
- API: `POST /api/connections/benchmark` takes the same body as `POST /api/test-connection`, answers `202` with a `runId`, and sends progress as `connection:benchmark` events on `/api/events`. A second run, or a run on a server that is translating, gets `409`. `DELETE /api/connections/benchmark` cancels the run, and `POST /api/connections/benchmark/limit` returns the server's reported limit and the steps a run would take.

### Queue

- A long job list, such as a Queue with hundreds of jobs, scrolls with the page instead of in a short box of its own that looked cut off. Rows near the screen are still the only ones drawn.

## [0.9.10] — 2026-12-02

### Queue

- The queue band gives each translating job its own row, with the connection, progress bar and time left lined up across rows. Before, wide screens put two jobs side by side on one line.

### Logs

- Opening the **Overview** on **Settings → Logs** pushes the log list down instead of covering it. The overview shows at its full height and the page scrolls past it to the list, which keeps **Follow**.
- The time since each entry stays on one line.

## [0.9.9] — 2026-12-02

### Queue

- The Library's **Pending** and **Translating** filters are one **Queue** filter. It lists the jobs translating now, then the waiting jobs in the order they will run, each with its place in line. A paused folder translation's jobs come last, marked **Paused · batch**. Links to the old filters open the Queue.
- **Pin** is now **Run next** and **Unpin** is **Move back**. A job moved to the front shows **Next**. With waiting jobs selected, **Run next (N)** moves them all to the front, in the order the Queue lists them.
- The queue band shows a line for each translating job, with its connection, progress and time left. It shows up to four, and links the rest to the Queue.
- API: `POST /api/jobs/run-next` with `{ "ids": [...] }` replaces `POST /api/jobs/:id/pin` and the unused `POST /api/jobs/reorder`. It moves the pending jobs among `ids` to the front, the first id first, and returns how many moved and how many were ignored.

### Translation

- A chunk request names how many lines it holds and asks the model to keep a two-line cue as one item. Some models, GLM among them, sometimes split a two-line cue and answered a 20-line chunk with 21 lines.
- A model reply that does not fit its chunk is logged as that, and the next connection translates the chunk. Before, the log said **LLM connection failed**, though the connection stays in use.
- Each LLM connection can set its own **Temperature**, from 0 to 2, which overrides the global one for the chunks, single lines, refinement and titles that connection translates. Leave it empty to use the global temperature. Some models translate more reliably at their recommended temperature. A retried chunk still raises the temperature from the connection's own value. Context analysis keeps its fixed temperature. **Test** uses the connection's temperature, or the global one when it sets none.

### Logs

- **Settings → Logs** opens with an overview for the last 24 hours, 7 days or 30 days: errors, warnings and all entries against the period before, log volume over time by level, the busiest categories with their share of errors, and the problems that repeat most. Click a bar, a category or a problem to filter the list to it.
- Each log entry shows its clock time beside the time since it was written.

### Scans

- **Hold a scan that would start more than** is off by default (0). Nothing is held back and no **New folder found** notice appears until you set a number. A value of 50 that was saved with your settings stays until you change it.

## [0.9.8] — 2026-12-02

### Folders

- Each folder has one **Folder settings** panel, opened from the folder header in the Library or from the folder's card under **Settings → Sources & Monitoring**. It holds what runs on its own, the source subtitle, extra languages, subtitles without a video, and a link to corrections. Directory rules and subtitle source rules move into it on first start. The old values are saved once to `config.json.pre-folder-settings.bak` next to `config.json`, and the log line names that file. An extra language whose task no longer exists is left out.
- **What runs on its own** is set per folder: follow the global settings, **New files only**, or **Manual only**. **New files only** remembers what is in the folder when you switch it on. Only movies added after that are handled automatically. A new subtitle for a movie that was already there waits for you. Files left alone show **Manual** in the Library, with their own filter.
- **If there's no usable subtitle** is set per folder: ask, transcribe, or transcribe and translate. The global default moves to **Defaults for folders without their own settings** under **Settings → Sources & Monitoring**, which also says how many folders override it.
- A scan that finds a new top-level folder with more work than the scan limit holds it and asks how to treat it: **New files only**, **Follow global settings** or **Manual only**. Small new folders follow the global settings as before.

### Scans

- A scan no longer floods the queue. When a top-level folder would start more than **Hold a scan that would start more than** items (50 by default, 0 turns it off), that folder starts nothing and the Library shows **Held back** with **Start** and **Dismiss**. Other folders carry on in the same scan. Work already queued from that folder counts toward the limit, so a folder copied in over hours is held too.
- The **Scan** button waits for videos to finish copying before it transcribes them, as the scheduled scan already did.

### Source subtitles

- A folder's source subtitle can fall back to another language. With **If there's no English subtitle, use the best one in another language** on, the scan picks a full subtitle over a forced one, a separate file over one inside the video, plain over SDH, a labelled file over an unlabelled one, then the most complete. The scan preview says when a fallback was used.
- A forced subtitle is never used as a translation source, and a subtitle already in a task's language is not translated into it. Simplified Chinese still feeds a Traditional Chinese task.

### Translate folder

- **Translate folder…** in the Library folder header translates a whole folder into one language, once. Pick the language, this folder only or with its subfolders, and whether to use text subtitles inside video files. A preview shows how many will be translated, from which source, what is skipped and why, and an estimate against your monthly token budget.
- A folder batch runs at low priority, so new files from other folders go first. It runs even with auto-translate off. The queue bar shows each batch with **Pause batch** and **Cancel batch**. A batch keeps its state across restarts.

## [0.9.7] — 2026-11-26

### Translation

- A reply from a local or OpenAI-compatible server that is cut off at the output limit is requested once more on the same connection with reasoning effort `low`, before its lines go to another connection. A model that spent its whole allowance reasoning then answers itself. This applies to chunks, to lines translated one at a time and to context analysis. **If a reply runs out of room**, on each local connection under **Settings → LLM Connection**, selects another effort or turns the retry off. Which value makes a model reason less differs by server. **Test** on the connection uses the selected effort.
- The log notes a context probe to a private or loopback host once for each host. Before, it added the warning on every probe.

### Convert

- **Translate** on the Convert page is available whenever an LLM connection is set up. Before, the page checked only the settings of the original single connection, so with named connections it asked for an LLM connection and kept the button disabled.

## [0.9.6] — 2026-11-24

### Translation

- A translation request that reaches the **Request Timeout** is no longer stopped while its job is still translating lines. The request is stopped once the job has gone one **Request Timeout** without a newly translated line. Before, a request waiting behind the job's other requests on a busy server was stopped, and three of those in a row failed a job that was still advancing. The 60-second limit of the per-line fallback and the 3-times limit on a whole reply follow the same rule.
- A chunk answered with the wrong number of lines, or cut off before its answer, is requested once more, in smaller batches if the connection keeps failing at that size, before the job falls back to translating its lines one at a time.
- Translation requests to a local or OpenAI-compatible server limit the length of the reply: 8,000 output tokens plus 400 for each line. A model that never stops generating is ended there. Before, it ran until the server's own limit and held up the job's other requests meanwhile.
- A reply cut off at the output limit is not read for an answer. Before, a line could be taken from the model's unfinished reasoning.
- A timeout message says how long the job went without a new line.
- Lines translated one at a time, after a chunk failed, are counted and written to the partial subtitle as each one is done. Before, they appeared only when the whole chunk was finished. A chunk translated by several connections at once still appears whole.
- Context analysis may use 16,000 output tokens, up from 6,000, so a model that reasons at length before answering reaches its summary and glossary.

## [0.9.5] — 2026-11-24

### Translation

- **Request Timeout** limits the time a translation request goes without new output from the model, not the length of the whole reply. Translation replies are streamed, so a slow model that keeps producing output is no longer marked as timed out. A reply still unfinished at 3 times the setting is stopped. Analysis, refinement and correction-check requests are not streamed: for them the setting still limits the whole request.
- A **Request Timeout** above 300 seconds takes effect. The HTTP client's own 300-second limits no longer end a request first.
- A connection is dropped for the rest of a job after 3 timeouts in a row, not 3 timeouts anywhere in the job. A successful request resets the count.

## [0.9.4] — 2026-11-24

### Transcription

- **Upload audio only** is on by default for new installations. An existing installation keeps its saved setting.
- Upload transport sends lossless audio for media above the 5 GB upload limit, whether or not **Upload audio only** is on. If the audio cannot be extracted, the job fails with the FFmpeg reason.

### Library

- A page opened just as a job starts no longer shows it as pending until the next poll: the page refreshes once its live-update stream connects.

## [0.9.3] — 2026-11-18

### Translation

- Formatting-only subtitle cues retain their original markup, timing and order while skipping model requests during analysis, translation, refinement and resume. Blank detection follows SRT, WebVTT, ASS and SSA formatting rules.

### State and recovery

- Startup acquires exclusive ownership of data, configuration and conversion-batch directories before loading or recovering state. Duplicate instances fail before changing saved work.
- Offline backup and restore include configuration, a consistent SQLite snapshot, custom conversion batches and translation resume sidecars. Restore validates checksums, remaps local paths and rolls back its own files after a failed write so the same destinations can be retried.

### Whisper backend

- The same-Compose backend uses the internal network by default. External access can be configured with token authentication.
- Transcription admission defaults to one active request per process. Busy requests receive HTTP 503 with a retry interval. JSON bodies, uploads and progress buffering are bounded.
- Cancelled uploads retain their admission slot until multipart writes and temporary-file cleanup finish.

### Verification

- Added Chromium regressions for settings persistence, failed-save retry, Stop, Cancel and server reconnect, with TypeScript checks and CI execution.

## [0.9.2] — 2026-11-17

### Translation

- Empty and whitespace-only subtitle cues stay blank through translation, refinement, retries, and resume. Cue timing and order are preserved.
- Blank translation requests respect Stop and Cancel. Resumed blank chunks complete without a model connection, and progress cleanup failures preserve completed output.

## [0.9.1] — 2026-11-08

### Library and translation

- Control file events and scheduled scans from one Library watcher. Its status shows the detection methods in use, and pausing it stops both.
- Split File reduces batch size for the rest of a job when a model repeatedly returns invalid replies. Other models keep their batch sizes.
- Subtitle quality warnings are off by default. Turn them on in **Settings → Interface**. Bilingual downloads appear when the source and translated cue timings match.
- Mobile Transcribe keeps selection within the open folder and shows Cancel while a batch is active. Library cleanup respects folders named `all`, and incompatible transcription requests report a conflict.
- Escape closes the Fix a word drawer and keeps unsaved edits in Preview. Convert keeps duplicate filenames distinct in ZIP downloads, and YouTube Notes updates after export.
- Settings keeps its navigation across Engine, Languages, Usage, and Logs. Recent usage calls show a compact row with expandable details.

### Security and publishing

- Hardened subtitle writes, redacted malformed connection settings, and restricted legacy model discovery. Scripts using `GET /api/models` can send `X-SubSmelt-Client: cli` or switch to JSON `POST /api/models`.
- Whisper restricts local inputs to standalone media and checks public URL connections and redirects. Safe URL mode uses native HTTP, HLS, and DASH downloads.
- The Windows installer runs system utilities from the Windows system directory. GPU checks are available from the tray after setup.
- Older Docker builds preserve the `latest` alias. Manual branch builds publish under a commit tag.

## [0.9.0] — 2026-11-06

### Library and translation

- Set a source language and fallback by folder in **Settings → Sources → Subtitle source selection**. The Library prefers an existing sidecar, can import an unambiguous embedded text track, and can queue speech recognition when it confirms captions are absent. Scan Preview shows each video's decision before you run the scan. Shared-filesystem speech recognition for unattended intake requires the 0.9.0 Whisper backend. See [Library subtitle intake](docs/library-subtitle-intake.md).
- Import embedded text tracks from the video panel. An optional Subtitle Edit and Tesseract setup adds PGS and VobSub image subtitle OCR. See [image subtitle OCR](docs/library-subtitle-intake.md#enable-image-subtitle-ocr).
- Check staged subtitles in Convert and review source and output quality warnings in Jobs. Completed translations with matching cues offer a bilingual SRT download.
- Sort the Files view by name or modified date. Scans show which paths they could not read, and a partial scan preserves saved title metadata. Large caption-first scans reuse cached probes even as new files fill the cache. Queue recovery keeps track of completed output and can stop a run while it waits for transcription to release the GPU.
- The Library reserves the desktop folder pane's width while loading. The first-run checklist stays hidden from the initial render when completed jobs are present.

### Transcription workflows

- Save processing profiles by folder with model, language, output format, corrections and translation targets. Use the shortcut at the top of Speech-to-text Settings to jump to profiles.
- Review source transcripts before translation, preview timing and line adjustments, and choose the translations to queue. The Transcribe header counts pending reviews, and the Library file panel links to the review for that file.
- Export timestamped Markdown notes from Library or URL transcripts. The JSON CLI can preview plans, submit work, wait for review or completion, and download results. See [processing workflows](docs/processing-workflows.md).
- Choose the audio track of a selected video. For upload transport, choose lossless audio-only upload and see bytes sent and phase timings in recent work.

### Whisper backends

- Reuse compatible raw recognition after a failed or interrupted render or publish step, or force fresh recognition for a new run.
- Split long subtitle cues and speaker turns at measured word boundaries when timing is available. whisper.cpp can supply usable word timings from its token offsets.
- Model downloads report progress and can be cancelled. The 0.9.0 Windows and macOS packages include these changes and support deferred publication for shared-filesystem subtitle intake.

### Deployment

- Configure optional Host validation and HTTP Basic authentication for SubSmelt. The app and Whisper backend can read supported credentials from mounted secret files, and new app logs redact known credentials. See [security and ingress](README.md#security-and-ingress) and [mounted secrets](docs/mounted-secrets.md).
- Updated request parsing, HTTP client, and schema validation dependencies to address production npm advisories.

## [0.8.4] — 2026-11-05

### Interface

- The Library's folder sidebar can be resized: drag its right edge between 100 and 480 px, or focus the edge and use the arrow keys, Home and End. Double-click the edge to reset it. Each browser remembers its own width. The sidebar stops at 40% of a small window, and a very narrow one hides file counts, pin buttons and folder icons; hover a folder for its full name.

### Whisper backends

- No changes and no new installers. The current backend release stays 0.8.0.

## [0.8.3] — 2026-11-05

### Translation

- Corrections no longer lose rules that were typed but not added: clicking **Save rules** used to store the list without the word pair still in the last line. A filled-in pair now joins the list when you click away.
- Leaving Settings → Corrections now saves the draft instead of dropping it. A draft with a problem is not saved, and a message says why.

### Settings

- Saving Settings now sends only the fields you changed. A tab left open could put old values back over newer ones when it saved, which could wipe correction rules saved from another tab or device.

### Whisper backends

- No changes and no new installers. The current backend release stays 0.8.0.

## [0.8.2] — 2026-11-05

This release replaces 0.8.1, which was withdrawn.

### Translation

- New **Corrections**: find → replace rules for words that keep coming out wrong, grouped in lists that you switch on for folders (for example "Serenity" → "Sereniti" in an AnKor channel only). Open any file in the Library to see and switch the lists for its folder, or manage every list under **Settings → Corrections**. A rule is one line; type a pair and press Enter, or paste many lines of `wrong → right` at once. Each rule runs **before translation** (on the source subtitle and on every new Whisper transcript, so the translator reads the right word and is told to keep it), **after translation** (on the translated file, optionally for some languages only), or both. Rules match a whole word, text anywhere (for Chinese or Japanese), or a regular expression. Only cue text changes; numbers, timings, styling, line endings and the file's modification time stay as they were, and each job logs what it replaced. See [docs/subtitle-corrections.md](docs/subtitle-corrections.md).
- **Check with the translator**: a correction rule for a word that is also an ordinary word ("anchor" the verb vs. the AnKor brand) can ask the LLM about each match, with the lines around it, and replace only those it confirms. An unclear answer or a failed request keeps the text as written. The cost shows under Settings → Usage as *Correction check*.
- Corrections also apply on the **Convert** page: lists on the whole library fix uploaded files too.
- Fix everywhere can **remember unticked files**: tick "Never apply this rule to the unticked files", and the rule keeps them as exceptions from then on. The rule's options list the exceptions and can clear them.
- Problems with a rule ("the replacement would be changed again", "lists undo each other") are now shown in the interface language.
- **Fix everywhere**: select a wrong word in a job's preview and click **Fix "…"**. The dialog saves the rule for the folder (or fixes just this file), lists every file that contains the word with before-and-after samples so you can untick the ones to leave alone, and can re-translate the translations made from fixed sources. Each list also has **Preview on my files**, which runs the same dry run for the whole list.

### Interface

- **Library folders**: a folder tree beside the list shows each folder's file count and a red dot when a translation in it failed. Pick a folder to see it with its subfolders. The status counts, filters and bulk actions (run pending, retry errors) then apply to that folder only. A header shows where you are, with a breadcrumb back up, the folder's counts and the correction lists that apply. Folders can be pinned, the open branches are remembered, and links keep the folder (`/?folder=AnKor/Tutorials`). On a phone the tree opens from a Folders button.
- The interface now comes in 10 languages instead of 32: English, 简体中文, 繁體中文, 日本語, 한국어, Español, Français, Deutsch, Português (Brasil) and Русский. Anyone who had picked another one sees English, except European Portuguese, which now shows Brazilian Portuguese. This changes only SubSmelt's own screens: every language is still available as a subtitle translation target and for Whisper.

### Whisper backends

- No changes and no new installers. The current backend release stays 0.8.0.

## [0.8.0] — 2026-11-04

### Settings

- Saving settings after a scan no longer shows "Not saved: media_scanned". The setting was never lost: the server records that flag itself.

### Whisper backends

- No changes. Rebuilt so the version matches the app.

## [0.7.9] — 2026-11-04

### Translation

- Faster start: the analysis pass now samples 500 lines by default instead of up to 5000, as the new **Analysis Sample** setting, and its reply is capped. A job shows "Analyzing file…" with a timer during this pass instead of sitting at 0%. Connections are probed at the same time, so a silent host costs its timeout only once.
- A retried or restarted job reuses its saved analysis instead of running the pass again, unless the source file, languages, prompt or Additional Context changed, or you force a re-translate.
- A stopped, failed or interrupted job continues where it left off instead of translating the whole file again. Finished chunks are saved beside the `.part` file and removed when the job ends. A forced re-translate starts over.

### Whisper backends

- No changes. Rebuilt so the version matches the app.

## [0.7.8] — 2026-11-04

### Translation

- Experimental: in Parallel mode with two or more connections, a new setting splits each file across every connection, so one long file finishes sooner. Files run one at a time, and each server takes at most `parallel_chunks` requests at once, or what its context window fits. When no chunks are left to hand out, a stalled chunk also goes to another machine and the first complete answer is written. Off by default.
- Stop and Cancel now end a retry backoff or an availability probe at once instead of waiting it out.
- A job queued just as the last one finished no longer waits until Stop in Single or Fallback mode.

### Whisper backends

- No changes. Rebuilt so the version matches the app.

## [0.7.7] — 2026-11-03

The first release in this repository's current history. It describes what
SubSmelt does today; earlier releases are no longer published.

### Translation

- Translates every subtitle in your media folders into any number of target languages, with an LLM on your own hardware (LM Studio, Ollama, vLLM, GPUStack) or a cloud API key (OpenAI, Anthropic, Google Gemini).
- Several LLM connections in single, fallback or parallel mode. While a transcription runs on the machine that hosts an LLM, translation moves to the next connection and comes back when it ends.
- Context-aware chunks with overlap, a glossary pass for names and terms, and parallelism tuned to the model's real context window. Stalled requests are retried before moving to the next connection.
- One naming standard (`Movie.eng.srt`, `Movie.chi.srt`), with existing files in other spellings recognised and never translated twice.
- A file watcher queues new subtitles within seconds. Pinning, force re-translate, graceful stop, resume after a restart, and `.part` files so an interrupted job is never left truncated.
- Token usage and estimated cost per day, model, call type and file, with an optional monthly budget.

### Library

- One Library view with a **Jobs | Files** switch. Jobs lists every translation job, plus videos with no subtitles (Transcribe) and languages never queued (Translate). Files lists one row per video with a chip for each language: done, queued, translating, failed or not queued.
- Search, folder, language and status filters on both. A file opens its panel, where **Translate to…** adds any language; every row's ⋯ menu has it too.
- Live progress, subtitle preview with search and editing, and failures explained with a next step.

### Speech to text

- An optional Whisper backend creates source subtitles where none exist, with faster-whisper, NVIDIA Nemotron and, on a Mac, whisper.cpp on Metal. Models are downloaded from the model manager; a Windows backend never lists the Mac-only Whisper (Metal) models.
- **Windows backend** (`SubSmeltWhisperBackend-Setup-0.7.7.exe`): runs as the signed-in user from `%LOCALAPPDATA%\SubSmelt`, started by the tray at sign-in. Start, stop, restart and generating an API key never ask for administrator approval. Setup removes the service older versions installed and carries its port and key over.
- **macOS backend** (`subsmelt-whisper-macos-arm64-0.7.7.zip`): a LaunchAgent with a menu-bar app, controlled the same way from its window.

### Also

- The Convert page converts or translates single `.srt`, `.vtt`, `.ass` and `.ssa` files, detecting legacy encodings.
- YouTube: follow playlists or channels; new videos are downloaded, subtitled, translated and saved as Markdown notes, with an optional allowlist and change feed for a second-brain mirror.
- 32 interface languages.
