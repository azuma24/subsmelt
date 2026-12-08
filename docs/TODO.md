# Open items

Known gaps with no work in progress. How SubSmelt works today is in
[CURRENT-STATE.md](CURRENT-STATE.md). Shipped work is in
[../CHANGELOG.md](../CHANGELOG.md).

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
      wizard walks a new operator through the 46 settings.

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
- [ ] **Send the folder's Corrections terms to Whisper as hints.** Not built,
      because the backend ignores `advanced_options.hotwords` (see
      `backend-whisper/README.md`, "Prompt and spelling hints"). On
      faster-whisper `small` (CPU, int8), hotwords within 80 tokens lost a
      30-second window of 220 and 300 wpm English, and the same terms in a
      60-token initial prompt still lost one or two windows of 300 wpm English
      in 5 of 16 runs, against 2 of 12 runs without hints. Mandarin and
      whisper.cpp (large-v3-turbo) lost nothing, and Japanese lost a window
      about as often without hints. Revisit with a way to apply terms that
      matches the no-hints baseline, such as correcting the transcript after
      recognition. The user's own initial prompt is passed through unchanged;
      a token cut and whisper.cpp's `--carry-initial-prompt` were tried only
      with hints and never measured alone.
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
- [ ] **A folder emptied on purpose keeps its jobs.** The scan removes the job of a deleted subtitle only when the folder above it still holds something, because an empty folder is also what an unmounted share looks like (`scanner/job-rows.ts`). Such rows stay until the folder holds a file again or is deleted; "Clear finished" removes them by hand.
- [ ] **In the YouTube download folder and in excluded folders, the job of a deleted subtitle keeps its claim on the output.** The scan skips those folders, so it never removes the job. A new transcript of the same video under another language name then fails with "Output already belongs to another job" (`queue.ts` `claimNextJob`, read from the code, not reproduced). Release a finished job's claim when its output is not on disk.
- [ ] **Translate on a new subtitle before the next scan answers "Another job already owns …"** when the deleted subtitle's job is still there (`file-translation.ts`). A scan clears it.
- [ ] **A language that reads Skipped because another subtitle of the video owns the output does not say so** in the file drawer, and offers no action. The owning subtitle's row in the same drawer carries the action.
- [ ] **A done YouTube video whose transcript alone is deleted still shows Done.**
