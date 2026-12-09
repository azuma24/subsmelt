# Open items

Known gaps with no work in progress. How SubSmelt works today is in
[CURRENT-STATE.md](CURRENT-STATE.md). Shipped work is in
[../CHANGELOG.md](../CHANGELOG.md).

## 1.0.3

The plan for the next release. 1.0.2 shipped on 2026-12-09.

### Vocal separation before transcription

- [ ] **Choose the model.** The prototype used UVR-MDX-NET Voc_FT on
      onnxruntime, which has no licence that allows bundling. Candidates:
      MERL's MRX (MIT weights, separate dialogue, music and effects outputs;
      needs a one-time ONNX export) or Kim_Vocal_2 (its trainer permits any
      use). Neither is measured yet: run the prototype's scripts on both.
      NVIDIA's public models do not fit (non-commercial weights trained on
      noise, or closed).
- [ ] **Build it as an option, off by default,** in the Whisper backend
      before recognition. Decided: on the CPU when the backend has no GPU
      (about 21 to 26 minutes for a two-hour film), on the GPU when it has
      one (about 4 minutes with CoreML). Keep sending 16 kHz audio; it holds
      most of the gain.
- [ ] **CoreML needs its batch size fixed to 1** and the ML Program format,
      or it takes none of the model's nodes and runs on the CPU without
      saying so.
- [ ] **Windows needs a GPU runtime for it** (the installer bundles CUDA
      for Whisper only), or the option says a film takes about 20 minutes
      longer.
- [ ] **Tell the user that song lyrics stay.** The model keeps a singer's
      voice, so lyrics reach the transcript.
- [ ] **This changes the backend,** so 1.0.3 ships `whisper-v1.0.3` with the
      app, not the app alone.

What the prototype measured: under an orchestral bed at -10 dB the word
error rate fell from 0.54 to 0.12 (Whisper small) and 0.51 to 0.08
(large-v3-turbo); clean speech was unharmed; output timing was sample-exact.
One clip per cell, so differences under about 0.05 are noise.

### Left open by 1.0.2

1.0.2's features merged on passing CI and the automated review, without an
independent review. These are the gaps their builders reported.

**YouTube channel folders and folder moves**

- [ ] **No move has run on a real network share.** Try "Move all into
      channel folders" on the NAS volume: whether it hard-links, slow
      renames, rounded file times, stale handles.
- [ ] **The multi-playlist run is not crash-tested in the repo.** A kill
      matrix for it exists on the local branch
      `wip/channel-batch-crash-harness` (90 of 90 cells passed on an earlier
      commit, when the run started at start-up). Port it to the button and
      add it to `scripts/folder-move-crash/`, with `mutants.mjs` entries for
      the placement guards.
- [ ] **The move without hard links has a window** in which a file another
      program writes can be replaced. It asks first; closing the window
      needs another way to claim the destination.
- [ ] **Convert and embedded-subtitle extraction do not ask whether a move
      holds the folder.** They fail cleanly and can leave a stray file.
- [ ] **A move record that names no checkable folder has no way out in the
      app.**
- [ ] **A transcription-history file with corrupt JSON reads as empty,** so
      a move carries nothing from it.
- [ ] **The hard-link probe leaves two empty dot-files** in the download
      and notes folders when it is stopped midway; the next probe removes
      them.

**Transcribe again as…**

- [ ] **A transcript made before 1.0.2 offers it only while its run is among
      the last 100 in the history.**
- [ ] **"Edited since" goes by the file's time,** so a tool that keeps file
      times, or a share whose clock runs behind, hides an edit.
- [ ] **A crash while a Corrections rule rewrites the new transcript leaves
      a duplicate transcript** under the fallback name.
- [ ] **An ordinary transcription can still write its fallback name over a
      file that is there** (`<stem>.<fmt>`); only re-transcriptions check.
- [ ] Never run against the real Whisper backend.

**Transcript cleanup: changed lines and Restore original**

- [ ] **A crash between writing the cleaned file and recording its edits
      shows "no record".**
- [ ] **Writers of translation outputs do not end a cleanup record,** so a
      file written where a cleaned transcript was deleted outside SubSmelt
      can meet a stale record; only the per-line check guards it.

**Translation review**

- [ ] **A source whose text changed under the same timings is not noticed**
      by Review now; a finished job records no key of its source.
- [ ] No browser test clicks Review now through to a fix-mode run, and none
      covers a review in parallel or split connection mode.

**Library flags and per-folder options**

- [ ] **Measure the background quality count and the jobs list on a library
      of thousands of files.**
- [ ] **A translation changed outside SubSmelt keeps its old count** until
      its preview opens.
- [ ] **Going back to 1.0.1 can drop a folder record** that sets only the
      three new options.
- [ ] Per-folder options are untried through the real YouTube pipeline.

**Everywhere**

- [ ] **The nine translated locales of 1.0.2's strings were written without
      a native reader.**
- [ ] `src/server/routes/youtube.ts` has an unused import that Biome warns
      about on every lint run.

### Tests and CI

- [ ] **Decide what a pull request runs.** A PR uses about 955 s of runner
      time. Docker arm64 on `main` only saves about 94 s, Node 26.0.0 on
      `main` only about 153 s; neither shortens the wait, because the
      browser job is the longest.
- [ ] **Three browser workers in CI** measured 130 s against 179 s on a
      4-CPU Linux machine; untried on GitHub's runners.
- [ ] **Six unit files at a time** measured 55 s against 77 s on Linux; it
      needs its own CI command, since Node ignores the setting from the
      environment.
- [ ] **Idle queue workers sleep up to 5 s** before taking a job; waking
      them when a job ends would shorten many queue tests and the app's own
      pick-up time.
- [ ] **A stopped connection retry keeps its 5 s timer,** which holds two
      route test files open.
- [ ] The listen-failure test hung for 30 s once, on its first run, cause
      unknown.

### Carried over

- [ ] **Speaker labels in subtitles.** Nemotron-3-Diarization is
      commercially usable and runs in the runtime the backend already has.
      A diarization swap was set aside before, so this is its own decision.
- [ ] **Keep the Library's view settings on the server,** so the per-folder
      sort follows the user to another browser.
- [ ] **A VTT file loses its NOTE and STYLE blocks when SubSmelt rewrites
      it.**
- [ ] **A cue cleared to nothing is dropped by ffmpeg** when the subtitle is
      muxed.
- [ ] **Mirror pull requests to Forgejo again.** PRs #11 to #17 went to
      GitHub only; the agents' Forgejo API token answers 401.

## Security

- [ ] **SubSmelt has no authentication and binds `0.0.0.0`.** The README says
      so. There is no optional token or auth mode.
- [ ] **Sign the Windows installer.** An unsigned installer shows a SmartScreen
      warning on every download. Signing needs a code-signing certificate.
- [ ] No rate limiting on either service.

## Refactoring

Sizes measured on 2026-12-08 with `wc -l`. The guideline is 200 to 400 lines
typical, 800 at most. These are the source files over 800, tests and fixtures
excluded.

- [ ] `backend-whisper/app/main.py` is **1311 lines**.
- [ ] `backend-whisper/packaging/windows/tray/whisper_gui.py` is **1174 lines**.
- [ ] `src/server/translator/ai-client.ts` is **835 lines**.
- [ ] `src/client/features/library/PreviewOverlay.tsx` is **833 lines**.

## Whisper control app (Windows)

- [ ] No model manager or diagnostics (the tray app has both)

## Product / UX

- [ ] **First-run flow is signposting, not a guided path.** Settings shows
      which steps are outstanding and the Library has a checklist, but no
      wizard walks a new operator through the 35 settings.

## YouTube

- [ ] **A cancelled premiere is retried about every hour forever.** Give
      `waiting` a limit.
- [ ] **A hard kill (SIGKILL) of the server outside Docker leaves yt-dlp
      running.** Normal stops and timeouts kill the whole process group.
- [ ] **A deleted task drops its section from the note**, because the export
      needs the task's output pattern. Store the output path in
      `subtitle_plan`.
- [ ] Not yet tried live: a real cookies.txt for a Private playlist, and
      opening a note in Obsidian.
- [ ] The rate-limit check exists twice (`sync.ts` and `isCooldownCause` in
      `worker.ts`).
- [ ] **Before a folder move may run unattended over the whole library.**
      `moveFolders` (`youtube/folder-move/batch.ts`) runs a list of moves and
      stops at the first that does not finish, but nothing calls it: the
      upgrade step that proposes the Channel/Playlist folders, runs at start
      before the pass that dates downloaded files, and shows its report is
      not built. The move has only run against local disks in tests. Not yet
      tried: the media volume the library is on, where a rename may be slow,
      a modification time may be rounded and links may not exist (the move
      then reads the new path and renames, which leaves another program a
      moment to write there); and a move interrupted by that volume going
      away between two renames. A folder that cannot be read stops a move
      and is never taken for an empty one, but that was tried with a folder
      that lost its permissions on a local disk, not with a share that
      answers with a stale handle or an I/O error. A stopped move needs a
      person: Finish with what is there is never chosen for them. A playlist
      that shares a folder with a stuck one cannot move until the stuck move
      is finished. A record that cannot be read and names no folder that can
      be looked into has no way out in the app.
- [ ] **Folder move leftovers.** A translation that waited for a move starts
      again when the move ends, but a transcription or an edit that was
      refused is tried again by hand. Convert and embedded-subtitle
      extraction do not ask about a move: a file one of them writes into a
      held folder reads as a stray file, not as the move's.
      Notes keep the old playlist name in their
      front matter until written again. The browser keeps its Library sort,
      open and pinned folders under the old path. Files a playlist left in
      older folders, through folder edits before moves existed, stay there.
      A job deleted during a move leaves its `.part` files, which move with
      the folder and stay until a translation of that output starts again.
      A record that stops being its playlist's own because the YouTube
      download folder was changed in Settings during the move is unreadable
      until the setting is put back.

## Open questions

- [ ] **A resumed job can mix two models' wording in one file**, because the
      work key (`translator/work-key.ts`) leaves out the model. Add the model
      to the key, or leave it.
- [ ] **Installs that stored the redaction marker as their API key** re-enter
      it once. Write a migration or leave it.

## Testing / infrastructure

- [ ] **Lock the Linux backend Docker image** like the Windows installer
      (`packaging/windows/constraints.txt`).
- [ ] The CI runner has no `ffmpeg`, so the backend's ffmpeg paths are only
      exercised against mocks
- [ ] **Three Biome a11y rules are off** (`useSemanticElements`,
      `useFocusableInteractive`, `noLabelWithoutControl`; reasons in
      `biome.jsonc`). Revisit the first two if the jobs table ever becomes a
      real `<table>`.
- [ ] **Render tests show the first frame only.** The `*.test.tsx` files
      server-render a page with seeded query data
      (`src/client/test-render.tsx`), so they run no effects and no clicks.
      Only `tests/browser/` covers interaction. `YoutubePage`, `NotesPage`,
      `TasksPage` and `JobDetailPage` have no render test.

## Later

Not scheduled for a release yet.

- [ ] **Two outages close together share one notice clock.** A new outage within 10 minutes of an answer carries the first outage's start (`dependency-wait.ts`), so the 30-minute notice can fire early after work ran normally in between. Reset the episode once work succeeds after the answer.
- [ ] **Parallel transcription is off.** The concurrency limit is a constant
      of 1 in `transcription/runtime.ts` (there is one GPU backend), so
      `WorkRunner` and the shared slots run one transcription at a time. The
      parallel path stays and its tests set the limit through
      `setTranscriptionMaxConcurrentForTests`. To bring it back, read the
      limit from a setting again; a raised limit then starts more queued work
      only at the next progress report, a scan, or a run's end, because a
      settings save tells `WorkRunner` nothing.
- [ ] **The preferred-Chinese parameter can collapse.** `.chi` is always
      Traditional now, but `language-codes.ts` and `subtitle-routes.ts` still
      take a `PreferredChinese` argument that every caller passes as
      `preferredChinese()` (always `zh-TW`). Drop the argument once tasks live
      in SQLite, so that move does not conflict with this one.
- [ ] **The folder's Corrections terms reach a transcript only after
      recognition.** The transcript cleanup (Settings → Translation Engine →
      Transcript Cleanup) corrects the transcript after recognition: the LLM
      gets the terms as spellings to keep, and the rules run again on its
      edits. Sending the terms to Whisper as hints is still not built, because
      the backend ignores `advanced_options.hotwords` (see
      `backend-whisper/README.md`, "Prompt and spelling hints"). On
      faster-whisper `small` (CPU, int8), hotwords within 80 tokens lost a
      30-second window of 220 and 300 wpm English, and the same terms in a
      60-token initial prompt still lost one or two windows of 300 wpm English
      in 5 of 16 runs, against 2 of 12 runs without hints. Mandarin and
      whisper.cpp (large-v3-turbo) lost nothing, and Japanese lost a window
      about as often without hints. Revisit only with a way to apply terms
      that matches the no-hints baseline. The user's own initial prompt is
      passed through unchanged; a token cut and whisper.cpp's
      `--carry-initial-prompt` were tried only with hints and never measured
      alone.
- [ ] **The transcript cleanup runs only inside a translation job.** A
      transcript nobody translates is never cleaned: a `same`-language task
      that copies the transcript, and a YouTube note exported without a
      translation job. Transcripts written before the cleanup existed carry no
      mark, so they are never cleaned either.
- [ ] **A transcript the LLM keeps failing on is asked again by every job.**
      The cleanup is all or nothing, so a batch that never gets a usable
      answer (a reply that always runs past `CLEANUP_MAX_OUTPUT_TOKENS`, for
      example) leaves the transcript uncleaned, and each job on it pays for
      the requests up to that batch again, and for `CLEANUP_RETRIES` (2) more
      on that batch when its replies are not edit lists. The retries ask at a
      higher temperature, so they help a stray reply, not a reply the output
      limit always cuts off. The job details say `no_answer` each time.
- [ ] **The 30-minute notice comes at the first ask after 30 minutes**, so
      between 30 and 40 minutes into an outage.
- [ ] **The YouTube loss count lives in memory**, so a restart lets a video
      that brings the backend down lose it 3 more times.

### Translator

- [ ] The untranslated-line detector misses short echoes (one or two words,
      capitalized lines, half-translated lines) and counts French kept on
      purpose in a French-to-English job ("C'est la vie."). It also counts a
      code statement with mostly plain words (`const user = await getUser(id)`).
- [ ] The canary costs one extra request for each declined line.
- [ ] A flaky server can pass a few source lines through. They stay visible as
      kept source in the job drawer; the count is not capped.
- [ ] **A chat request that a proxy times out while the host's model list
      still answers fails the job.** Only a probe that gets the proxy's page
      reads as an outage, so a gateway whose read timeout is shorter than a
      long reply looks like a failing server.

- [ ] **Quality checks cover translated SRT and VTT outputs only.** Not built:
      checks on raw transcripts before translation, on ASS and SSA outputs, and
      on the Convert page, and limits the user can edit (they are constants per
      language in `translator/quality-profile.ts`).
- [ ] **Fix cannot split an over-long cue into two cues.** A cue whose text
      needs more than two lines keeps it and stays flagged; on 40 Traditional
      Chinese outputs measured on 2026-12-08 that was 12% of cues, since
      Whisper-length cues often hold more than two lines of 16 characters. Not
      built, because a split changes the cue count and the start times, and the
      preview, a manual edit and the bilingual download pair output cues with
      source cues by start time.
- [ ] **The translation review runs only inside a translation job.** Not
      built: the Convert page, whose batches have no job row to keep flags on;
      a per-folder or per-task choice (`review_pass` is global); and a review
      of files translated before the option was on, short of Re-translate.
- [ ] **Lines the review left out are reviewed again only by
      Re-translate.** A part of the file without a usable answer, too long
      for the model's window, or cut off by an outage is left as translated
      and counted in the job details, and nothing asks for that part again
      later; Re-translate pays for the whole translation and review again.
- [ ] **The review shows no progress of its own.** The job says "Reviewing
      translation…" with an indeterminate bar, not how many lines are done.
      The transcript cleanup shows nothing at all while it runs at 0%.
- [ ] **A correction that moves or changes a tag is dropped, not offered.**
      The review keeps a correction only when it keeps the line's breaks and
      its `{...}` and `<...>` tags in the same order, so a correction that
      would need a tag moved (an ASS `{\an8}` on another part of the line)
      leaves only the note, for a manual edit.
- [ ] **The review's window is the probe's, and only LM Studio has a
      probe.** Other servers start with 40-line requests and 4000 tokens for
      the reply, and get smaller requests only after one is refused as too
      long.
- [ ] **The finished file waits for the review in flag mode too.** Flag mode
      never changes the file, but publishing before the review would need the
      queue to tell a review in progress from a finished output: today it
      skips a pending job whose output exists, so a stop or restart during
      such a review would end the job skipped and drop its review. The
      review's time limit (2 s a line, from one request timeout plus a minute
      to 20 minutes) bounds the wait.

### Storage

- [ ] **Corrections originals have no restore button.** The first rewrite keeps
      each original in `DATA_DIR/corrections-originals/`; restoring means
      copying it back by hand. A file replaced at the same path (a new
      transcript) keeps the copy of the first one.
- [ ] **Two tasks may still share a language code** in data saved before the
      check existed. `tasks.lang_code` has no unique index, so such a config
      still migrates. Add the index once no install holds duplicates.
- [ ] **`*.pre-tables.bak` copies are never removed.** Delete them by hand once
      the upgrade is trusted.

### Settings

- [ ] **A failed Scanned-switch save is hidden behind the folder drawer.**
      The switch saves at once, but its save status shows only on the page
      behind the modal (`SourcesSection.tsx` `toggleScanned`).
- [ ] **Hand-edited exclusions with a backslash or trailing slash.** The
      server normalizes them, the client's `parseFolders` does not, so the
      drawer can show the wrong Scanned state for such an entry.
- [ ] **Turning a parent back on also scans a child skipped earlier.**
      Skipping a parent drops the child's own entry.
- [ ] **A pattern without `{{lang_code}}` keeps the old language's file after a language change.** With `{{name}}.translated.srt`, a task moved from Japanese to German treats the Japanese file as German. Refuse the change, or require `{{lang_code}}`, for such a pattern.

### Found while fixing 1.0.1

- [ ] **"Ask me" doesn't ask.** A folder's "When a video has no subtitle: Ask me" only leaves the video alone with a "No subtitles" chip. Make it really ask (a "needs you" view), or rename it.
- [ ] **The folder settings drawer closes on Escape without asking about unsaved changes.** It is a native modal dialog, and the app's confirm box draws underneath it, so it needs an inline prompt.
- [ ] **The file drawer's "skipped" reason ignores the folder settings while they load or fail** (`LibraryPanel.tsx`), and the list row still says "No language applies" for that case.
- [ ] **`input-switch-polyfill.css` ships twice** (one hashed copy, one not) and the unhashed copy is cached as immutable.
- [ ] **A done job whose output was never written can show Done** in a scanned folder where the file's language does not apply (seen once, not traced).
- [ ] **Re-translate on a skipped job replaces a file SubSmelt didn't write** when the user explicitly asks; the row doesn't say the file isn't SubSmelt's.
- [ ] **The mount check knows only `overlay` roots**, so `fuse-overlayfs`, `btrfs`, `zfs` and `vfs` Docker storage drivers miss a container-local download folder (no false warning, only a missed one).
- [ ] **A folder emptied or deleted on purpose keeps its jobs.** The scan removes the job of a deleted subtitle only when the subtitle's own folder was read and still holds something. An empty folder is also what an unmounted share looks like, and a folder that is absent is also what a wrong or half-attached disk looks like (`scanner/job-rows.ts`). The Library hides the rows of a deleted folder, but the jobs stay until the folder exists again and holds a file; "Clear finished" removes them by hand.
- [ ] **A language that reads Skipped because another subtitle of the video owns the output does not say so** in the file drawer, and offers no action. The owning subtitle's row in the same drawer carries the action.
- [ ] **A done YouTube video whose transcript alone is deleted still shows Done.**
