# Processing workflows

Use a folder's **Folder settings → Source subtitle** to enable caption-first automation in that folder and its subfolders. It sets the source language and what to do if the video has no captions. **What runs on its own** decides whether the folder follows the global settings, handles new files only, or waits for you. See [Library subtitle intake](library-subtitle-intake.md).

New jobs save their resolved processing settings at submission. An explicit run override takes precedence over inherited defaults. The backend URL and credentials are read when the job runs. CLI submission receipts survive restarts.

## Watch a translation

In **Library → Files**, select the eye on the file's row. If several languages
are available, choose the matching language code. You can also open the file
panel and choose **Row actions → Preview** beside **Cancel**. Queued and
skipped languages have no eye.

Preview refreshes about every four seconds. The progress bar and line count
cover the whole file, even when you filter the list. Parallel workers can
finish lines out of order.

| Stage | What to expect |
|---|---|
| **Analyzing** | SubSmelt reads the source for context. It can skip this step if it has a saved analysis. |
| **Translating** | New translations briefly highlight as they arrive. The estimate appears after at least 10 seconds and three new lines, if work remains. |
| **Reviewing** | If translation review is enabled, SubSmelt checks the translated lines. The count can already show 100%. |
| **Finalizing** | SubSmelt prepares the output file. Wait for **Download** before you use it. |

Resumed lines count toward progress. The estimate uses only the current run's
translation speed and excludes review time. When you **Re-translate**, Preview
hides the previous translation. The old file stays on disk until the new one
is ready.

- Select **Translated only** to hide pending lines. Before the first result,
  you'll see **Waiting for the first translation…**.
- Search in either language. On a phone, tap the magnifying glass to open
  search. **Copy All (TSV)** copies the rows that match the current filters.
- Preview is read-only while the job runs. When it finishes, you can edit,
  [fix a word](subtitle-corrections.md#fixing-a-word-you-spot-fix-everywhere),
  or download the result without reopening Preview. **Show only changed**
  shows lines whose translated text differs from the source. You can also
  download a bilingual SRT when the source and translation start times match.

## Translated titles

SubSmelt requests the title automatically when translation starts. Preview
shows it under the file name as soon as it's saved. If a new output folder
doesn't exist yet, SubSmelt waits until it has written the subtitles there.
If the first request fails, SubSmelt retries once on the connection that
finished the subtitles. A missing title does not fail the translation.

Each output folder stores its titles by language in a hidden file named
`.subsmelt_titles.json`. This also works with custom folder and file names.
Include hidden files in your [media backup](backup-restore.md#create-a-backup).
The old **Translated Title Sidecar** setting no longer applies.

Opening a finished translation without a saved title can send a
[title request to the model](security.md#translation-privacy). Later previews
reuse the saved title. The queue also fills in missing titles for jobs skipped
because their output already exists. **Stop** cancels that work.

## Speech services

The Library, Transcribe page, CLI and YouTube fallback use the service selected
under **Settings → Speech-to-text**. [Connect to ScribeCrate](../README.md#connect-to-scribecrate)
to use its hosted model. **Test speech-to-text** checks a saved server without
uploading a file. Changing the active service affects the next attempt, including
queued jobs. A running attempt stays on its original connection.

The work API returns the planned provider in `plan.provider`. After recognition,
`provider` and `model` identify the service and model used. If you switch
providers, a retry keeps the audio track, language and output format and uses
the new provider's recognition settings. A rejected key leaves work queued.
Saving the corrected key for the active service triggers another check.

## Completion

Pass `--note` when you submit through the CLI to download timestamped paragraphs of a Library transcript as a Markdown note. A raw speech recognition checkpoint lets the SubSmelt backend reuse compatible recognition when a later render or publish needs retrying. **Choose audio track** on a single selected video uses the stream index reported by FFprobe. **Upload audio only**, on by default, uses lossless mono FLAC when the backend needs an upload. Media above the 5 GB upload limit is always sent this way. Phase timings and bytes uploaded appear under recent work.

To measure the upload on your own media, run `npx tsx scripts/benchmark-transcription.ts --help`. Compare timing and subtitle hashes before changing the default. The comparison runs full upload and audio-only upload sequentially. Model warm-up can affect the measured time.

## JSON automation

Run the client from the repository with Node 26. Set `SUBSMELT_URL` or pass `--server`. If a reverse proxy requires authentication, set `SUBSMELT_AUTHORIZATION_FILE` to a file containing the full Authorization header value. `SUBSMELT_AUTHORIZATION` also works.

```bash
export SUBSMELT_URL=http://localhost:3000
node scripts/subsmelt.mjs plan --file /media/shows/episode.mkv
node scripts/subsmelt.mjs submit --file /media/shows/episode.mkv --key episode-42
node scripts/subsmelt.mjs status WORK_ID
node scripts/subsmelt.mjs wait WORK_ID --timeout 1800
node scripts/subsmelt.mjs download WORK_ID --note --output episode.md
```

File input paths belong to the SubSmelt server. Each command prints one JSON object. Submission returns stable job IDs and accepts an idempotency key during work retention. Use `status` without an ID to list recent work. Use `cancel WORK_ID` to stop queued or active work. Pass `--force` when a run should perform fresh speech recognition.

Exit codes are 0 for success, 1 for server or client I/O errors, 2 for invalid arguments, 3 for failed or cancelled work, and 4 for a wait timeout. Run `node scripts/subsmelt.mjs --help` for the command list.
