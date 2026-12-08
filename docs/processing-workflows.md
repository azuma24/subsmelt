# Processing workflows

Use a folder's **Folder settings → Source subtitle** to enable caption-first automation in that folder and its subfolders. It sets the source language and what to do if the video has no captions. **What runs on its own** decides whether the folder follows the global settings, handles new files only, or waits for you. See [Library subtitle intake](library-subtitle-intake.md).

New jobs save their resolved processing settings at submission. An explicit run override takes precedence over inherited defaults. The backend URL and credentials are read when the job runs. CLI submission receipts survive restarts.

## Completion

Pass `--note` when you submit through the CLI to download timestamped paragraphs of a Library transcript as a Markdown note. A raw speech recognition checkpoint lets the backend reuse compatible recognition when a later render or publish needs retrying. **Choose audio track** on a single selected video uses the stream index reported by FFprobe. **Upload audio only**, on by default, uses lossless mono FLAC when the backend needs an upload. Media above the 5 GB upload limit is always sent this way. Phase timings and bytes uploaded appear under recent work.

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
