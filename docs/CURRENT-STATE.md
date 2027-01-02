# SubSmelt: how it is built and how it runs

This page describes SubSmelt as the code on `main` has it. It covers the parts,
how they connect, the rules that keep work safe, and where each piece lives. It
has no history. For what changed and when, read
[../CHANGELOG.md](../CHANGELOG.md). For open work, read [TODO.md](TODO.md).

## What SubSmelt does

SubSmelt is a self-hosted service for one operator. It scans a media folder,
finds subtitle files, and translates each one into the target languages the
operator sets, with an LLM. A video with no subtitle can get one from speech to
text, through a separate Whisper backend. SubSmelt can also follow YouTube
playlists and channels: it downloads new videos, makes their subtitles,
translates them, and writes a Markdown note per video.

Three things ship from this repository:

| Deployable | Built from | Published as |
|---|---|---|
| SubSmelt app | `Dockerfile` | `ghcr.io/azuma24/subsmelt` (amd64, arm64) |
| Whisper backend, Windows | `backend-whisper/packaging/windows/` | `SubSmeltWhisperBackend-Setup-<version>.exe` |
| Whisper backend, Apple Silicon | `backend-whisper/packaging/macos/` | `subsmelt-whisper-macos-arm64-<version>.zip` |

The backend also has a Linux `backend-whisper/Dockerfile`, which no workflow
publishes.

The app and the backend carry separate versions: `version` in `package.json`
and `_DEFAULT_VERSION` in `backend-whisper/app/version.py`. They match only
after a coordinated release, which bumps both and pushes the `v<version>` and
`whisper-v<version>` tags on one commit. An app-only release pushes only
`v<version>`, and the backend keeps the version of its last release. In both
cases the app's GitHub release uses `--latest=false`, so GitHub's Latest link
stays on the backend downloads. [RELEASING.md](RELEASING.md) has the steps.

## The stack

- The server is Node.js with Express 5, written in TypeScript and run with `tsx`
  in development. The Docker image uses `node:26-slim`. `package.json` allows
  Node `>=26 <27`.
- SQLite holds the database, through `better-sqlite3` in WAL mode.
- The client is a React 19 single-page app built with Vite and Tailwind CSS 4.
  It uses `@tanstack/react-query` for server data and `react-router-dom` for
  routes.
- LLM calls go through the Vercel AI SDK (`ai`) with the OpenAI, Anthropic,
  Google, and OpenAI-compatible providers.
- The Whisper backend is Python with FastAPI. It runs three engines:
  faster-whisper, NVIDIA Nemotron through the bundled `nemo-speech`, and
  whisper.cpp on a Mac (`backend-whisper/app/transcribe.py`).
- The image bundles `ffmpeg` and `yt-dlp`.
- Biome lints and formats the TypeScript. Ruff does the same for Python.

## How the parts connect

`src/server/index.ts` is the one server process. It serves the built client
from `dist/client`, mounts every `/api` route, and at boot starts the workers in
this order:

1. Reset jobs left `translating` to `pending`, and mark interrupted
   transcription attempts as failed. Then take each YouTube folder move a
   stopped process left as far as the disk can prove (`youtube/folder-move/`),
   before the server listens and before anything reads a stored path.
2. Date downloaded YouTube files, for up to 30 seconds
   (`youtube/media-dates.ts`), newest downloads first. If time runs out, work
   starts once the file being dated is done, or after 5 more seconds
   (`IN_FLIGHT_DATING_WAIT_MS`), and the files not yet dated wait for the next
   start. So an upload or subtitle intake sees a file's time change only when
   that file's dating hangs, and then fails once and is retried; the log names
   the file. A missing file or one with no known upload
   time is looked at again after a day.
3. Recover and start the transcription work runner.
4. Start the library watcher, resume the translation queue, and start the
   YouTube worker.

`src/server/state-bootstrap.ts` runs before anything else. It takes an owner
lock (`.subsmelt-owner.sqlite`, `state-ownership.ts`) in each of the data, the
config, and the Convert batch directories, so two processes never share one
state.

### Storage

| What | Where |
|---|---|
| Settings | `CONFIG_DIR/config.json` (`src/server/config.ts`) |
| The last 10 earlier versions of `config.json` | `CONFIG_DIR/config-backups/` (`src/server/config.ts`) |
| Translation tasks, jobs, logs, folder settings, translation batches | `DATA_DIR/subsmelt.db` (`src/server/db.ts`) |
| Followed playlists | `DATA_DIR/subsmelt.db` (`youtube/playlists.ts`) |
| YouTube folder moves in progress or stopped, one row for each playlist (`youtube_folder_moves`) | `DATA_DIR/subsmelt.db` (`youtube/folder-move/intent.ts`) |
| LLM usage ledger (`llm_usage`) | `DATA_DIR/subsmelt.db` (`src/server/usage.ts`) |
| YouTube videos, sync state, note changes | `DATA_DIR/subsmelt.db` (`youtube/store.ts`, `youtube/note-journal.ts`) |
| Log file | `DATA_DIR/app.log` (`src/server/logger.ts`) |
| Queued transcription work | `DATA_DIR/transcription-work.json` (`transcription/work.ts`) |
| Transcription history | `DATA_DIR/transcription-history.json` (`transcription-history.ts`) |
| Files with no speech found | `DATA_DIR/transcription-no-speech.json` (`transcription-history.ts`) |
| Files whose last queued transcription failed or was cancelled | `DATA_DIR/transcription-unfinished.json` (`transcription-history.ts`) |
| YouTube cookies | `DATA_DIR/youtube/cookies.txt` (`youtube/cookies.ts`) |
| `yt-dlp` scratch space, emptied at boot | `DATA_DIR/youtube/tmp` (`youtube/ytdlp.ts`) |
| Downloaded `yt-dlp` | `DATA_DIR/bin/yt-dlp` (`youtube/ytdlp.ts`) |
| Convert batches | `DATA_DIR/convert-batches` or `CONVERT_BATCH_DIR` |
| Partial translations | `<output>.part` and `<output>.part.json` beside the output |
| Subtitles as they were before Corrections or the transcript cleanup first rewrote them | `DATA_DIR/corrections-originals/<path in the media folder>` (`corrections.ts`) |
| Review flags of each job's last run (`job_review_flags`) | `DATA_DIR/subsmelt.db` (`src/server/review-flags.ts`) |
| Which subtitle contents SubSmelt's Whisper wrote, and which were cleaned (`transcript_marks`, by SHA-256) | `DATA_DIR/subsmelt.db` (`src/server/transcript-marks.ts`) |

A translation task is one target language with its output pattern, for example
`{{name}}.{{lang_code}}.srt`. Tasks are rows of the `tasks` table, and
`config.ts` keeps its task functions (`getTasks`, `createTask`, `updateTask`,
`deleteTask`) over it. Followed playlists are rows of `youtube_playlists`: the
`follow` column holds a follow's settings as JSON and is `NULL` once the
playlist is unfollowed. The row stays after an unfollow, because the videos it
downloaded keep pointing at it.

Every row that names a task or a playlist has a foreign key to it. Each
relation has its own delete policy:

| Rows | Point at | On delete | Why |
|---|---|---|---|
| `jobs.task_id` | `tasks` | cascade | A job of a deleted task can never run, and the Library has no language to show it under. The delete dialog has always said "All associated jobs will also be removed". |
| `translation_batches.task_id` | `tasks` | cascade | A folder batch translates into one task. Its jobs go with the task; `jobs.batch_id` is set null as before. |
| `youtube_playlist_tasks` | `tasks`, `youtube_playlists` | cascade | Which tasks a follow makes subtitles with, in order. A deleted task leaves every follow. |
| `folder_tasks` | `tasks`, `folder_settings` | cascade | A folder's extra tasks. A folder left with no choice of its own then loses its record (`dropFolderSettingsThatInheritEverything`). |
| `youtube_videos.playlist_id` | `youtube_playlists` | restrict | A video and its note outlive the follow. A row with videos cannot be deleted, so unfollowing only clears `follow`. |

Deleting a task is refused with 409 while one of its jobs is translating,
because the worker still holds the task (`deleteTask` checks and deletes in one
transaction). The route then removes the `.part` files of the deleted jobs. A
deleted task's id is never handed out again: `tasks` uses `AUTOINCREMENT`.

An edit that moves a task to another language (its resolved target language
or its standard code changes) runs in the same transaction as the save
(`updateTask`). Its `done` and `skipped` jobs are deleted: they stand for the
old language's files, which stay on disk untouched, so the Library shows the
new language as not translated and no force re-translate can write into an
old-language name. Its other jobs get the new language's output name in their
own folder and lose their `output_claim`, and the route removes their old
`.part` files and logs both counts. A job translating now refuses the edit
with 409, as deleting the task does. An edit that keeps the language (a
spelling such as `en` to `eng`, the prompt, enabling) leaves the jobs alone.

Three tables hold what SubSmelt knows about subtitles inside videos
(`db.ts`). `embedded_probes` is a cache of each video's track list, keyed by
path and checked against size, modification and change time; losing it costs one read per
video. `embedded_extractions` is the extraction queue, one row for each video.
`extracted_subtitles` records which track of which version of a video a
subtitle was written from.

### Server-sent events

The client opens one `EventSource` on `GET /api/events` (`src/server/sse.ts`).
The server broadcasts events such as `job:progress`, `queue:waiting`,
`scan:complete`, `transcription:progress`, and `youtube:video`. It sends a
heartbeat every 30 seconds and refuses more than 100 clients.

On the client, `src/client/hooks/sse.ts` maps each event kind to the
react-query keys it invalidates. A new event kind needs an entry there, or no
page refreshes for it. While the stream is open, `useSsePollInterval` slows the
pages' polling down.

### The translation queue

`src/server/queue.ts` runs translation jobs from the `jobs` table. A run starts
a pool of worker slots, one per configured connection and at most 32. Each slot
reads the LLM mode again before every claim, so a mode change applies mid-run:

- `single` and `fallback` run one job at a time. `fallback` moves to the next
  connection when one fails.
- `parallel` runs one job per connection, with the other connections as
  fallbacks.
- `parallel` with `llm_split_file` on runs one file at a time and sends its
  chunks to every connection at once (`translator/split-run.ts`).

`claimPendingJob` in `db.ts` claims a pending job in one SQLite transaction,
so two slots never take the same job. The queue skips a job whose output file
already exists, unless the job is forced (`force`).
`acquireConnectionLock` (`src/server/connection-lock.ts`) holds a connection for
the job, with a bounded wait. `queue/run-job.ts` extracts the source and probes
the model's context window. Translation applies source corrections and optional
transcript cleanup before processing the lines. `queue/state.ts` holds the
live job state.

**Stop** sends running jobs back to `pending` and aborts title repair for
skipped jobs. **Cancel** ends one job as an error. **Retry** continues from
its saved chunks.

#### Translated titles

After planning, `earlyTitle` starts title translation alongside the subtitles.
If the output directory does not exist, the first request waits until the
subtitles are saved. If an early request fails, the queue retries once on
the job's current connection, which can change during fallback or split work.
If subtitle translation fails, the job cancels the outstanding title request
before releasing the connection. A title failure alone leaves the subtitles
intact.

`queue/titles.ts` looks up the title in the output directory's
`.subsmelt_titles.json` by media name and language code. The name comes from
the video or, for a standalone subtitle, the source file without its extension
and language suffix. Forced jobs request a fresh title. After the workers
finish, the queue checks for missing titles on jobs it skipped because their
output already existed.

#### Live Preview

An open [Preview](processing-workflows.md#watch-a-translation) polls
`GET /api/jobs/:id/preview` about every four seconds. While the worker holds a
`SubtitleTranslation`, its `preview()` method supplies both tracks. Each
line's `completed` flag and the header's `completedLines` come from the same
set of cue indexes. This handles out-of-order results and translations
identical to the source. The estimate excludes `resumedLines` and uses only
`translationElapsedMs` from the current run.

Without a live snapshot, `routes/jobs.ts` reads the files. During translation
or an interrupted forced run, only the partial output can supply target text.
The previous finished file stays on disk until the new output replaces it.
The client keeps editing and downloads hidden until the job is done.

The response includes `translatedTitle` as soon as the title is available.
For a missing title, the field is absent while translating and `null` when
done. Only `null` triggers the client's `POST /api/jobs/:id/title` request.
This lets older translations acquire a title without sending duplicate
requests during a live preview.

### The translator

`src/server/translator/engine.ts` exports `translateFile`, which translates one
file:

1. Open the subtitle (`subtitle-translation.ts`) and apply source corrections.
2. Build the context: glossary analysis, series memory, and the system prompt
   (`context.ts`, `prompt.ts`).
3. Resume from saved cues, ask again for the saved lines the checkpoint marks
   untranslated, then run the chunk pass (`chunk-pass.ts`, `chunk-worker.ts`).
   The saved lines have their own budget of 5 rounds per run
   (`roundsPerResume`), and asking stops at the first unanswered request.
   Each chunk cascades through the job's connections (`chunk-translator.ts`).
4. When a chunk's replies do not fit, such as a miscounted or cut-off answer,
   the translator sends the chunk again in halves. A piece of 5 lines or fewer
   goes line by line (`MIN_HALVED_CHUNK_LINES` in `fallback-policy.ts`). Once
   2 such pieces of a file have not fit (`HALVING_MISFITS_PER_FILE`), the
   file stops halving and every later chunk that does not fit goes line by
   line.
5. The translator asks again for lines that come back untranslated, together
   with the chunk's other flagged lines (`untranslated-line.ts`). The budget is
   one round per chunk and 20 rounds per file (`UNTRANSLATED_RETRY`). A retry
   replaces the first answer only when its share of source-script letters is at
   least 0.25 lower. The detector does not count names (also ones that start
   in lowercase, such as `iPhone`), an answer of names only, English terms
   kept in the singular, a line whose words are more than half code
   (`codeShare`), such as `npm install react`, or, in a file mostly in another
   script, a line already in the target's script. A sentence that only
   mentions a program, a site or a flag still counts.
6. Give each leftover cue one more try (`translateLeftovers`) and apply output
   corrections.
7. With `review_pass` on, review the translation (see Translation review
   below), then publish.

Chunk size (20 lines) and the analysis sample (500 lines) are constants, not
settings (`CHUNK` and `ANALYSIS_MAX_LINES` in `translator/plan.ts`). Each
connection may set its own temperature from 0 to 2 in Settings. A connection
that sets none uses `DEFAULT_TEMPERATURE` (0.3) from `src/shared/llm.ts`.

The chunk hedge (`chunk-hedge.ts`) sends a stalled chunk to another connection
when workers run out of chunks, keeps the first complete answer, and aborts the
other request.

Incremental saves go to `<output>.part`, and the real output path gets the file
only when the job finishes. Because the queue skips a job whose output exists,
unless the job is forced, this rule keeps a partial file from passing as
finished. `<output>.part.json`
(`cue-progress.ts`) records which cues are really translated, under a work key
(`work-key.ts`). The key hashes the source bytes, the languages, the prompt, and
the refine setting. A job resumes only from progress saved under a matching
key. The key leaves out `review_pass`, because the review never changes the
text the chunks saved.

**Transcript cleanup.** With `transcript_cleanup` on, the LLM fixes recognition
errors in the job's source before the work key is taken, so the key names the
cleaned bytes (`queue/transcript-cleanup.ts`). It runs only on bytes that
`transcript_marks` records as a transcript SubSmelt's Whisper wrote, and only
once: the bytes it read and the bytes it wrote are both marked `cleaned`, so a
second task for the transcript and a resumed job leave it alone. The bytes it
wrote are marked before the rename and the bytes it read after it, so a crash
in between leaves the old file to clean again and never leaves cleaned bytes
marked `transcribed`. When Whisper writes a transcript, its bytes are marked
`transcribed` even if the same bytes were cleaned before.
`translator/transcript-cleanup.ts` sends up to 50 cues per request, 3 cues on each
side as context to read only, and the source rules' replacements and the
series glossary as spellings to keep. The reply is a sparse list of
`{ index, text }` edits. An edit counts only for a non-empty cue of the batch,
with the same line breaks in the same order (a newline, or ASS `\N` and `\n`),
unchanged digit groups and tags, no unsafe display characters,
no empty line between them, no timing line, and an edit distance, ignoring
case, of at most `MAX_EDIT_SHARE` (0.4) of the cue's length rounded down. The
floor is `MIN_EDIT_ALLOWANCE` (2), or `MIN_EDIT_ALLOWANCE_CJK` (1) in Chinese,
Japanese and Korean text, and the distance is always less than the cue's
length, so a short line is never replaced whole. The guard limits how much of
a line may change, not what the change means: "I can" may still become "I
can't". The plain source rules then run on each edit again, so the cleaned
file needs no correction on the next run.

A transcript is cleaned whole or not at all. A context overflow or truncated
reply halves the batch. A reported context limit can also reduce the reply
budget. If one cue still cannot fit, cleanup stops. When a reply is not an
edit list, the batch is asked again up to `CLEANUP_RETRIES` (2) times, each
time at a temperature `CLEANUP_RETRY_TEMPERATURE_STEP` (0.2) higher than the
last, so a server that answers the same request the same way gives a new reply.
When no connection answers, the batch is not asked again. Every usable
connection was tried once, and the SDK already retried a server or network
error once (`maxRetries: 1`). Asking again would make a stalled connection cost
three request timeouts instead of one, and three timeouts in a row
(`CONNECTION_TIMEOUT_LIMIT`) would log the connection as dropped for the rest
of the job while the translation goes on using it. Either way, a batch left
without a usable answer stops the cleanup there. The transcript stays unchanged,
the job translates it as it is and the outcome is `no_answer`. The next attempt
can reuse completed batches from `transcript_cleanup_progress` when the bytes,
format, language, hints and model connections still match. Saved proposals
are checked again before use. A fresh transcription or completed cleanup clears
its progress, and startup removes entries older than 30 days. When every connection is
down, the job waits like a translation does (`throwWhenEveryConnectionIsDown`),
during a retry as well, so an outage never uses up the retries.

The work key hashes the source bytes, not the setting. Turning
`transcript_cleanup` on for a job stopped before its transcript was cleaned
rewrites the source when the cleanup fixes a line, which gives the job a new
work key, so it translates its chunks again. A job that was stopped after a
`no_answer` run starts again the same way when its next run cleans the
transcript. Turning the setting off keeps a stopped job's chunks.

`withSourceLock` lets one job at a time prepare a source file, and a Cancel or
a Stop ends a job's wait for it. The write goes through `rewriteSubtitleFile`,
which refuses a file that changed while the LLM read it. The job row's
`transcript_cleanup` keeps the outcome of the last run as JSON
(`shared/transcript-cleanup.ts`) for the job details; every reset that clears
`kept_source_lines`, the claim of a pending job included, clears it too.

#### Quality checks

With `quality_checks` on, a finished job also checks its output
(`translator/quality.ts`). The check covers SRT and VTT outputs and flags four
kinds of cue:

- `cps`: more characters per second than the reading-speed limit.
- `overlap`: still on screen when the next cue in time starts. A file need not
  list its cues in time order, so every check and fix looks at the next cue by
  start time, not the next one in the file.
- `short`: on screen for less than the minimum duration.
- `long_line`: a line wider than the line limit.

The limits depend on the task's target language and come from the Netflix
timed-text style guides (`translator/quality-profile.ts`): 42 characters per
line and 20 per second for languages without a profile of their own, 17 per
second for Russian, Hebrew and Vietnamese, 22 for Hindi, Thai 35 and 17 (tone
marks and upper and lower vowels not counted), Chinese and Cantonese 16 and 9,
Japanese 13 and 4, Korean 16 and 12. The minimum duration is 833 ms (500 ms for
Japanese).

Nothing about the flags is stored. The preview computes them from the output
file each time, so a manual edit or a Fix shows at once, and gives each line
its flags. Its `quality` field reports `missing_output`, `unsupported_format`,
or `checked` with each kind's count and how many of those a Fix would clear
(`assessCues` runs the fix of every kind and checks again). The job details
show that number, say what the other flags need instead (a shorter
translation, or new timing in a subtitle editor, since the preview edits text
only), and offer Fix only when it would clear something.
`POST /api/jobs/:id/quality-fix` fixes the kinds in its body and writes the output with the same owner check as a manual
edit, so it refuses (409) a file that another job writes. The fixes change only
end times and line breaks. An overlap ends at the next cue's start. A cue that
is too fast or too short extends into the free time before the next cue, up to
7 seconds long. A cue with an over-long line is broken into at most two lines
(`maxLines` in `translator/quality-profile.ts`): after punctuation when both
lines fit, else at the most balanced break. Chinese and Japanese break between
two characters only where `Intl.Segmenter` ends a word, and never before a mark
that may not start a line. A cue that fits in no two-line split keeps its text
exactly, and so does a cue with two speakers, whose dash lines already fill both
lines. A second fix changes nothing, and a cue the rules cannot fix stays
flagged. Because a fix never moves a start time, the preview rows, a manual
edit and the bilingual download pair output cues with source cues by start
time alone. The bilingual file ends each cue where the translation ends it.

ASS and SSA outputs are not checked. Their layered and positioned events
overlap on purpose, and the renderer wraps their lines.

#### Translation review

With `review_pass` set to `flag` or `fix`, a translation job reviews its
translation once, after the output corrections and before it publishes the file
(`translator/review-job.ts`, `translator/review-pass.ts`). It reads the text
that will be published, so it also runs after the Refinement Pass. Each request
holds up to 40 cues (`REVIEW_BATCH_CUES`), each as its number, its source and
its translation, with 2 cues on each side to read only (each cut to 200
characters), the job's notes (its additional instructions, the series glossary
and the context analysis), up to 50 glossary terms that occur in the batch,
and, when the user wrote their own translation prompt (a task's override, or a
global prompt that differs from the default), that prompt under "The
translator was told". The prompt says that a line condensed for reading, a
subject or object the source leaves implied and the translation names, and
words moved across a line break are not errors, that a suggestion keeps
`<i>`, `{\an8}` and `\N` exactly, and not to flag when unsure. A name or
number counts as wrong only when it means a different person, place, thing or
amount; the same name in another script or in its usual form (katakana for
kanji, a standard Chinese rendering) is not an error.

The reply is a sparse list of `{ index, issue, note, suggestion }` flags. The
issues are `meaning` (a wrong speaker, gender or tense included), `omission`,
`addition`, `name_or_number`, `untranslated` and `other` (`shared/review.ts`).
A flag counts only for a line of the batch whose source and translation both
have text, once per line, with a known issue and a note. The note is cut to 300
characters. A line every connection declined, which kept its source text,
keeps only an `untranslated` flag.

The plain output rules run on every suggestion. One guard then decides whether
a suggestion is kept at all (`isSafeReplacement` and `settleSuggestions`): it
must differ from the line, keep its line breaks (ASS `\N` included), pass the
manual edit's rule unchanged (`cueTextForEdit`, below), keep its `<...>` and
`{...}` tags in the same order, and not read as the source sent back
(`untranslatedLineCheck`) unless source and target are the same language. It
must also show as written: no control character (C0 and C1 other than the
newline, the BOM, U+2028 and U+2029), no bidi embedding or override
(U+202A to U+202E), no isolate (U+2066 to U+2069) left open or closed without
an opener, no interlinear annotation mark (U+FFF9 to U+FFFB), no tag character
(U+E0000 to U+E007F) outside an emoji tag sequence, no lone surrogate, and in
ASS no `{` or `}` outside an override block. Marks and joiners that
right-to-left text uses (LRM, RLM, ALM, ZWJ, ZWNJ), isolates that close, and
emoji tag sequences (U+1F3F4, tag characters U+E0020 to U+E007E, then U+E007F,
as in the flags of England, Scotland and Wales) are allowed. Any other suggestion is dropped, and its flag keeps the note
alone. `flag` records the flags, offers each kept suggestion to Apply, and
publishes the translation byte for byte as it would be without the review.
`fix` writes every kept suggestion into its line. A corrected line no longer
counts as kept source or untranslated. Timings and the number of cues never
change.

The review sizes its requests to the smallest context window the probe found
among the job's connections (`reviewContextTokens`, LM Studio only): a quarter
of the window for the reply, at most 4000 tokens; the notes at most 30% of the
rest, and at most 1500 tokens when the window is unknown; and as many of the 40
cues as the rest holds by `estimateTokens`, with a 10% margin. Notes too long
lose their glossary entries and headings first, since each request carries
the terms its own lines use, so the summary and the characters stay; then whole
lines from the end. An analysis entry with `category: person` stays with the
summary, since its description says who the character is, so the review can
still check 他 against 她. A request the server refuses as too long for its window
(`ContextOverflowError`) does not count against the connection: when the error
names the window, every later request is sized to it, and otherwise the batch
is halved until it fits. A single cue that still does not fit is left out with
reason `too_long`, and batches go back to the size they had before the overflow,
so one huge line in a 300-cue file costs about 16 requests instead of one a
line.

Once every cue is translated, the translation is the deliverable, and the
review never fails the job. A reply that is not a flag list is asked again up
to `REVIEW_RETRIES` (2) times, each at a temperature 0.2 higher; a request no
connection answers is not asked again. Either way that batch is left out with
reason `no_answer`, and the review goes on. Three batches left out in a row
(`REVIEW_FAILED_PARTS_LIMIT`) end the review. When no connection can be
reached, the review stops at once and the rest is left out with reason
`unreachable`; it never throws the outage, so the job neither waits nor counts
a connection loss. The review also has a time limit, `reviewTimeLimitMs`:
`REVIEW_TIME_PER_LINE_MS` (2 s) a line, at least one request timeout
(`request_timeout_s`, 300 s by default) plus `REVIEW_TIME_MARGIN_MS` (1 min),
since a single request may take the whole timeout, and at most
`REVIEW_TIME_MAX_MS` (20 min), or that floor when it is longer. With the
default timeout that is 6 to 20 minutes. When it runs out, the request in
flight is stopped, the flags so far are kept, and the rest is left out with
reason `out_of_time`, so a server that answers `/models` but hangs holds the
file for the limit at most. The file is published after the review in both
modes: the queue skips a pending job whose output exists, so a review that had
already published would end as `skipped` after a stop or restart. The outcome
is `reviewed`, with a `gap` of
`{ lines, of, reason }` when lines were left out, or `skipped` with the reason
when no line was reviewed. Usage counts the requests as `review`.

The review saves its progress in `<output>.part.json` under the job's work key,
with a key of its own that hashes the mode and every reviewed line: the cue it
reached, the flags so far and the lines left out. A job stopped during the
review goes on from that cue. When the review key no longer matches, the review
starts over. A fix is applied once, at the end, onto the text the checkpoint
holds, so a stop never applies one twice. While the review runs, the job row
in `GET /api/jobs` carries `reviewing_since` (SSE `job:reviewing`), and the
queue band and the job details say "Reviewing translation…".

Before it marks the job done, `settleJob` writes the outcome to the job row's
`review_pass` (JSON) and the flags to `job_review_flags`, one row per flagged
cue (`queue/review-pass.ts`, `saveJobReview` in `review-flags.ts`), and logs
one line with stage `review`. The claim of a run deletes the job's rows, and
every reset that clears `transcript_cleanup` clears `review_pass`. The preview
reads the rows only while `review_pass` says the last run reviewed, so an
earlier run's flags never show, and returns them as `review` with one query by
job id.

Apply is `POST /api/jobs/:id/review-flags/:index/apply` (`routes/job-cues.ts`).
The request carries no text: the server writes the flag's stored suggestion,
after the same guard (422 `review_suggestion_unsafe`), and only while the line
still holds the text the review read (409 `review_line_changed`); the preview
hides Apply on a line that changed and says so once. Apply and every manual
edit, `PUT /api/jobs/:id/cues`, share the owner check (409 `output_in_use`) and
the write. A manual edit makes CR line ends plain and drops blank lines at
either end of the text, so a text cleared to nothing saves an empty cue
(`cueTextForEdit` in `translator/cue-edits.ts`). The same rule decides for the
review's suggestions, through `isSafeReplacement`. It follows what standard
players read, ffmpeg and browsers among them, and refuses an SRT or VTT edit
with a blank or whitespace-only line inside the text (`edit_blank_line`: most
players end the cue there), or with a line a lenient player reads as a timing
line (`edit_timing_line`: two clocks around `-->`, with or without spaces,
`,` or `.` before the milliseconds, hours optional; the pattern is
`LENIENT_TIMING_LINE`, apart from the parser's stricter `TIMING_RE`). A VTT
edit is also refused when its text holds `-->` anywhere (`edit_vtt_arrow`: the
WebVTT spec forbids it); in SRT, `A --> B` as ordinary text is saved. Neither
rule applies to ASS, where a cue is one `Dialogue:` line. Every edit must then
read back as the same cues (`edit_breaks_cue`): the text is written into the
middle cue of a small file of the output's format and parsed again, and the cue
count, every timing and the other cues must stay as they were and the cue must
read as the text written (ASS keeps no spaces at a line's ends). Where a cue
ends depends only on its own text, so the small file answers for any file. A
refused edit is a 400 with the `line` it names, a code per reason, and a
message that says the reason. Either marks a
flag applied exactly when its line then holds the suggestion. Turning the
setting on does not run finished jobs again; Re-translate reviews them, and so
does Review now. Convert has no job row and is never reviewed.

Review now (`POST /api/jobs/:id/review`, `routes/job-review.ts`) runs the
review alone on a finished job's output, in the mode the request names:
`{ mode: "flag" | "fix" }`, and anything else is refused with
`review_mode_invalid`. The client offers the setting's mode, or flag mode while
the setting is off, names it in the confirm, and sends the mode the owner
confirmed, so a setting changed in between cannot turn a Flag review into one
that rewrites the file. It offers nothing until the settings have loaded. The
route sets `jobs.requested_review` to that mode. The job is a finished
translation the whole time:

- While the review waits, the row's `status` stays `done`. The queue takes
  waiting translations and these rows (`QUEUED_WORK` in `db.ts`), so a batch's
  pause or cancel, a clean-up of waiting jobs and a task's move to another
  language treat the row as the done job it is.
- While the review runs, the row's `status` is `translating`, which keeps
  Re-translate, delete and edits away from the file. `translationStatus`
  (`shared/jobs.ts`) and its SQL twin `TRANSLATION_STATUS` report `done` to
  everything that asks what the file's translation is: `GET /api/jobs` returns
  `status: "done"` with `review_state` `queued` or `running`, and scans and
  translate requests see a done job.
- A stop, an outage or a restart sends the row back to `done` with
  `requested_review` kept (`returnJobToQueue`), and the next run goes on from
  `<output>.part.json`. A cancel (`DELETE /api/jobs/:id/review`), a failure or
  a finished review clears `requested_review` and removes that file.

SSE `job:review` carries `{ jobId, state }`, with `state` `queued`, `running`
or null, and at the end a `result` of `reviewed`, `skipped` or `failed`. The
review-only run leaves the row's `duration_seconds`, `started_at` and token
counts alone, since the queue's time estimate and the translation estimate read
them; its requests count in Usage as `review`.

`reviewFinishedOutput` (`translator/review-output.ts`) pairs each source line
with the output line at the same place. It first checks that the output's cues
still sit where the source's do (`outputFollowsSource`: the same count with the
same start times, or a subsequence when the output dropped cues). When they do
not, the review does not run and its outcome is `skipped` with reason
`source_changed`. Since 1.0.3, finished jobs also store a SHA-256 digest of
the source cue texts and timings in `jobs.source_digest`. Review now checks it
before sending the lines. Older jobs use timing alignment until retranslated.
Both paths recheck the source and alignment before writing fixes.

`saveJobReview` replaces earlier flags only where the new review read the
lines. A review with no result leaves the earlier outcome and flags, and adds
`retry` with the reason to that outcome. A review with a `gap` keeps the
earlier flags, dismissed or not, on the lines it did not read
(`ReviewReport.unread`). In fix mode a correction is written only while its
line still reads what the review read.

Dismiss (`PUT /api/jobs/:id/review-flags/:index`, `{ dismissed }`) takes a flag
out of the counts and keeps its row. The preview returns dismissed flags, and
shows each as a muted note with Undo. Apply all
(`POST /api/jobs/:id/review-flags/apply`) writes every suggestion still on
offer in one write and returns the lines it skipped with the reason.

### Transcription

SubSmelt sends media to the speech service selected in Settings.
`src/server/transcription/backend.ts` binds the protocol, URL and token for
one attempt. The queue and YouTube fallback both go through the same runtime.
`GET /api/transcribe/health?provider=whisper`, `scribecrate` or `lemonade` can
test any saved connection without switching the active one.

- **SubSmelt backend** checks `/health`, uploads to
  `/transcribe/upload/stream` and reads NDJSON progress. Older servers may
  lack a health route or need the JSON upload route `/transcribe/upload`.
  Only this service offers `/logs` and model management under `/models`.
- **ScribeCrate** checks the API key at `/v1/models` before any upload.
  `scribecrate.ts` sends multipart audio to `/v1/audio/transcriptions` and
  renders timed segments from `verbose_json`. History and completed work
  show the model reported by discovery. The request uses the API alias
  `whisper-1`. Translation stays in SubSmelt.
- **Lemonade** uses the same two routes with the model in `lemonade_model`.
  `lemonade.ts` offers every whisper.cpp size, downloaded or not (Lemonade
  downloads a missing one on first use, or `lemonade-models.ts` starts, follows
  and cancels a download that Lemonade itself runs), reads the language
  code from `language_probabilities` (whisper.cpp names languages in English),
  names Chinese by the script of its text, repairs segment clocks and drops segments without a letter or digit. It
  always receives audio, because whisper.cpp cannot open a video.
  `lemonade-audio.ts` cuts it in pauses into pieces of up to a minute, so a
  repetition loop cannot run on; a looping piece is tried three times, then
  keeps each line once. Pieces also give progress and fix one language early.

`http-upload.ts` handles the media for every service. With
`transcription_audio_only_upload` on by default, SubSmelt packs the audio
into mono FLAC with `ffmpeg`. Media over 5 GB always goes as packed audio.
ScribeCrate also needs local packing for a selected track. If required
packing fails, the upload stops.

Queued plans store the resolved recognition choices and their provider.
Credentials and the server address come from live settings when a run starts.
A retry or queued job that changes providers keeps the language, audio
selection and output format. It uses the new provider's recognition defaults
so prompts and hardware overrides stay with their original provider.

`transcription/runtime.ts` owns one transcription attempt:
`runTranscriptionAttempt` and `withTranscriptionRun`. It limits concurrent runs
to one, a constant (see [TODO.md](TODO.md)), with one set of slots that
transcription work and the YouTube worker share. A run takes its slot only for
the backend call, waits for it first in, first out, and gives up the wait when
it is cancelled. The limit is read at each take and each release, so a raised
limit lets waiting runs in. The run then waits for the GPU gate, records each
attempt in `transcription-history.ts` and wraps long SRT and VTT lines using
the requested or detected language. It applies source corrections in a private
staging directory. A new file is published by hard link, with an exclusive
copy on shares without link support for ordinary transcriptions. The copy
can be interrupted mid-write. Both the language name and fallback name are
protected from unconfirmed replacement. The run records the published bytes in `transcript_marks`
(`markTranscribed`). Only a transcript marked there can be rewritten by the
transcript cleanup, and the LLM work waits for a translation job. A `TranscriptionAttempt` runs one attempt's steps: recognize,
publish, then succeed or fail. `in-flight.ts` refuses a second run on the same
file.

Work that the library scan or the CLI queues goes through
`transcription/work.ts`.
`WorkRunner` runs queued items from `DATA_DIR/transcription-work.json`, oldest
first, up to the concurrency limit at once. Each item still takes a
runtime slot for its backend call, so an item that starts beside a YouTube run
at the limit shows as running while it waits for that slot. A lowered limit
lets the running items finish and starts fewer. A raised one starts more at a
run's next progress report, a scan, or a run's end. A file queued again
while its cancelled run still winds down waits for that run to end, since
`in-flight.ts` would refuse it. An item set to `transcribe_and_translate` scans
that video afterwards so the translation jobs of its new transcript start; the
video's other subtitles are left to the next library scan. When a note is also
requested, the worker persists it before handing off to translation. It can
recognize the published transcript by path and hash after a restart.

### The library scan

`scanAndEnqueue` in `src/server/library-scan.ts` runs a scan. A manual scan, a
watcher poll, and a settings change all go through it, and two scans never run
at once. One scan does this:

1. `walkLibrary` (`src/server/scanner.ts`) walks `MEDIA_DIR`. The work is split
   across `src/server/scanner/`: `walk.ts` lists files, `library-index.ts`
   pairs videos with subtitles, `task-outputs.ts` tells a source from a
   translation, `intake.ts` decides caption-first sources, and `plan.ts` plans
   the jobs.
2. Folder settings decide what may start on its own in each folder
   (`folder-settings.ts`, the `folder_settings` table). A folder can follow the
   global settings, take new files only, or stay manual.
3. Videos with no usable subtitle become transcription work when the folder's
   rule allows it and a backend is set. A video whose last queued run failed or
   was cancelled is skipped until the file changes. Only a manual scan tries it
   again, so a poll cannot repeat a failure without end.
4. The scan hold (`scan-hold.ts`) holds a top-level folder whose new work would
   pass `scan_hold_limit`. The Library lists held folders with **Start**.
5. `walk.commit` writes the new jobs and extractions and starts both queues.

Between steps 2 and 3, `planTracks` in `scanner/tracks.ts` looks inside videos
([Subtitles inside videos](#subtitles-inside-videos)).

`scanner/plan.ts` records each source's title key in the source directory
and in both the planned and previously saved output directories. This keeps
titles for custom output names and subfolders. Only a complete scan that
commits jobs can prune stale titles. Single-video requests skip pruning.
`scanner/title-sidecars.ts` rechecks the directory under the same lock used
to write titles.

A job stands for its source subtitle. `scanner/job-rows.ts` checks the disk for
every job whose subtitle the walk did not list. A subtitle counts as deleted
when all of this holds:

- The scan read every folder.
- The walk read the subtitle's own folder, and that folder holds something. An
  empty folder is what an unmounted share looks like. A folder that is absent
  beside its neighbours is what a wrong or half-attached disk looks like.
- The stat of the subtitle answers "no such file". Any other error says nothing.

At the commit, a deleted subtitle takes its job with it when the job is over:
done, skipped, or failed (`jobIsOver` in `dead-jobs.ts`, `sourceDeleted` in
`scanner/task-state.ts`). A waiting or running job stays, and so does a failed
folder translation, which extracts its subtitle from the video on retry. A job
changed after the scan read the jobs is not judged. A removed job owns no
output in the plan, so a new subtitle of the same video gets the job. A
translation still on disk stays as a file. The scan result and the
`scan:complete` event carry the count in `removedJobs`. A preview removes
nothing but plans the same way and counts what a scan would remove.

`missingJobPaths` hides Library rows and removes nothing. It names the absent
subtitles and outputs of those jobs. For a file in a folder that no longer
exists, the nearest folder above it that the walk read must hold something.

The walk never reads the folders it skips (the YouTube folder and excluded
folders), so the scan removes no job there.

A job that is over, whose subtitle is deleted and whose output is not on disk,
still holds its output name. `removeDeadJobsFor` in `dead-jobs.ts` removes it
when another job is about to take that name: at Translate
(`file-translation.ts`) and when the queue claims a job (`claimNextJob` in
`queue.ts`). It lists the folder and removes the job only when the listing
succeeds and names neither file. This works before the next scan and in the
folders the scan skips.

The library watcher (`src/server/watcher.ts`) does no file watching. It runs a
scan every `auto_scan_interval` minutes unless `watcher_paused` is on.

### Subtitles inside videos

`src/server/embedded/` finds, chooses and saves the text tracks of a video.

- `tracks.ts` runs FFprobe once for each version of a file, three at a time,
  and keeps the answer in `embedded_probes`. Raise `CLASSIFIER_VERSION` there
  when a track would be classified differently, so every video is read again.
- `identify.ts` names a track's language and kind from its tag, title, flags
  and line count. If a dialogue track's language stays open, `tracks.ts` reads
  the first minutes of its text. Chinese of an unknown script gets the key
  `zh`, which matches no target and is never a source.
- `choose.ts` picks tracks. It never picks a forced, signs, commentary or
  image track.
- `extract.ts` reads any number of tracks in one FFmpeg pass. Two full reads
  run at once (`EXTRACTIONS_AT_ONCE`), shared by every caller.
- `save.ts` validates the text and publishes each file under a staged name.
  `claimFileName` (`shared-files.ts`) hard-links it, or on a share without
  hard links claims the name with an empty file and renames over it.
- `queue.ts` is the persistent extraction queue. A row keeps the tracks still
  to extract and the ones that failed for this version of the video, so a scan
  does not try those again. A second attempt reads the tracks one at a time,
  because FFmpeg gives up on all of them when it cannot open one.
- `bulk.ts` plans a folder, selection or library. The preview and the run use
  the same plan.

A scan opens only videos it would translate or transcribe, unless
`embedded_scan_extract` is on. A preview answers from the cache and counts the
rest as unchecked. It opens videos only in folders with a source language.

A job whose subtitle is still inside its video has `source_track`. The queue
extracts it before the job takes an LLM connection, and reads ahead for the
next two jobs (`queue/batch-source.ts`), so no connection waits for a disk.

Measured on a Mac mini with local storage, generated files: 3,000 MKV files
took 57 s the first time, 0.2 s with nothing changed, and 90 s to extract
9,000 tracks. Eight tracks of a 5 GB MKV took 0.3 s in one pass and 2.3 s one
by one. A network share is slower, and it was not measured.

### YouTube

`src/server/youtube/` follows playlists and channels with `yt-dlp`.
`YoutubeStore` (`store.ts`) owns the video tables. It refuses any status move
that the table in `video-status.ts` does not allow. A video moves through these
statuses in order: `new`, `queued`, `downloading`, `transcribing`,
`translating`, and `done`. Side statuses are `waiting` (a premiere not out
yet), `skipped`, `unavailable`, and `failed`.

`YoutubeWorker` (`worker.ts`) ticks every 30 seconds. It runs every `yt-dlp`
call through `ytdlp.ts`, which passes an argument array, starts the process in
its own process group, and kills the whole group on stop or timeout. The calls
use two serial lanes (`lanes.ts`):

- The video lane takes downloads and caption fetches, which can take an hour.
- The metadata lane takes the short calls a person may wait on: a preview, a
  playlist check, and a date lookup.

Both lanes refuse calls during a cooldown. When YouTube rate-limits or asks for
a bot check, the cooldown starts at 1 hour and grows to at most 24 hours.

The YouTube flow runs like this:

1. A check lists the playlist on the metadata lane (`sync.ts`). The
   playlist's `backfill` filter decides which older videos join: all, none, or
   those posted since a date. A filter change can release skipped videos, and
   **Undo** puts the last change back (`backfill-undo.ts`). The change
   records, for each video it moved or left waiting for its date, where the
   video was before and where the filter put it. Later date checks and the
   Shorts and live switch update that record. Undo returns each video still
   where the filter put it, and leaves alone any video downloaded, picked or
   skipped by hand since. Only a change that releases videos can be undone,
   only while some of them still wait to download, and only for 7 days after
   the change (`UNDO_WINDOW_MS`); the route refuses otherwise.
2. In `auto` mode new videos go to `queued`. In `manual` mode they wait as `new`
   for the operator.
3. The video lane downloads the media into `youtube_download_dir`, a folder
   inside `MEDIA_DIR` (`download.ts`).
4. The subtitle step (`subtitles.ts`) reuses the saved source if present.
   New follows default to `creator_source`. SubSmelt tries creator tracks in
   the spoken language first, then other uploads. It skips automatic captions
   and live chat. It saves the first usable SRT beside the media. A failed
   fetch goes through the normal retry policy. Whisper runs only if no track
   produces usable text. Each translation in `subtitleTaskIds` uses that one
   source. The subtitle plan records its language in `spoken`. Whisper detects
   the audio language per video in this mode. The translation queue detects
   the source from the cues for jobs under the YouTube download folder,
   leaving any fixed source on the library task unchanged.
   Existing follows retain their strategy. `prefer_youtube` can download
   creator tracks separately for each target. `whisper_only` skips YouTube
   captions. The follow dialog and the playlist's folder settings both edit
   the same playlist fields. Both can submit new targets in `subtitleLanguages`.
   The server reuses matching tasks and saves new ones with library scans
   disabled in the same transaction as the playlist.
5. `onSubtitlesComplete` is the only way out of `translating`. It writes the
   note into the notes folder, `/notes` (`NOTES_ROOT` in `store.ts`, `note-export.ts`). The video then moves to
   `done`, or to `failed` when one of its translations failed.

An ordinary failure retries after 10 minutes, 1 hour, and 6 hours, and the
fourth failure sets `failed`. A video whose subtitles cannot be made yet, for
example because the backend is away, looks again after 2 minutes. If that pass
asked YouTube for captions before waiting for the backend, it looks again after 1 hour
(`NOT_YET_AFTER_YOUTUBE_MS`). An active cooldown replaces both waits. A date
lookup that finds nothing asks again after 1 hour, doubling up to 7 days. A
check, a filter change and the Shorts and live switch each ask for at most 20
dates, and only for dates whose wait is over. A video a change cannot decide
waits under Skipped for the checks, even one that was queued. Unfollowing
forgets the waits of the playlist's videos.

#### Names and folders

The downloader saves media under the cleaned title, for example
`Episode 1.mp4`. A name collision adds a suffix such as `Episode 1 (2).mp4`.
`youtube/file-names.ts` can identify a download by the video ID in its
`.info.json` file or by the ID in a legacy file name.

At startup, `youtube/rename-downloads.ts` renames legacy downloads and their
companion files before workers start. A later startup finishes interrupted
renames. Videos with queued or active transcription and playlists with an
unfinished folder move wait for a later startup.

A follow stores YouTube's title in `youtube_playlists.title`, and every check
refreshes it (`setYoutubeTitle`). The name the user gives is `name` in the
follow's JSON. `readPlaylist` derives `title`, the name every screen, log line
and note shows: the user's name, or YouTube's title while there is none. A
check never writes `name`.

A preview suggests the name a follow starts with (`suggestedFollowName`). A
title that names no channel ("Latest", and yt-dlp's "Videos", "Popular videos",
"Short videos", "Live streams", "Members-only videos") becomes the channel's
name, or the channel's name and the title when another follow already uses
that folder. A follow into a folder another follow uses is refused with 409
`folder_in_use`, compared without regard to case.

`PUT /api/youtube/playlists/:id` refuses a changed `folder`: only a folder move
changes it (`youtube/folder-move/`, `PUT /api/youtube/playlists/:id/folder`).
A move from Edit keeps the folder's parent and renames its last part. A
placement (below) gives a channel folder and a name, and the folder becomes
the two parts `Channel/Playlist` straight under the download folder
(`destinationOf` in `own-folders.ts`). Every part is one plain folder name.

**Channel folders.** `youtube/channels.ts` keeps two tables.
`youtube_channels` has one row for each channel a followed playlist belongs
to: its key (YouTube's channel id, or `name:<name>` when a listing gave no
id), its name as last seen, and its folder. `youtube_playlist_channels` has
the channel of a playlist and `placed_at`. No row, or no `placed_at`, means
the playlist was followed before channel folders and is still outside one. Both
tables are made with `CREATE TABLE IF NOT EXISTS` and no other table changes,
so a 1.0.1 database and a later one upgrade the same way, and every follow
they hold starts as pending. Nothing moves until a person asks.

The channel is the one the playlist belongs to (`channel` and `channel_id` of
the listing), not the channel of its videos, so the owner's own playlists go
under the owner's channel. These rules decide the rest:

| Case | Rule |
| --- | --- |
| The channel of an old follow is not known | Nothing is fetched for it. The playlist cannot be moved, and its row says why. Its next check stores the channel (`learnChannel`, called from the worker's check); then it can be moved. |
| A followed channel (`UU…`) | Its id is in the playlist id and its name is on its videos, so it is known without a listing (`learnUploadsChannels`). |
| YouTube names no channel at all | The playlist stays where it is, and its row keeps saying why. |
| Two channels with one name | The key tells them apart. The second gets a numbered folder, `Serenity (2)`. |
| Names that differ only in case, in Unicode form, or in characters the notes folder drops | They count as one folder name (`sameFolder`), so the second channel is numbered too. |
| A name that is no folder name | `folderFromTitle` over `safeNoteName`: reserved characters become spaces, at most 80 characters, and `Channel` when nothing is left. |
| A channel renames itself | The row's name follows. The folder stays until the owner renames it. |
| The playlist's folder was renamed by hand | Its last part is kept: `My talks` becomes `Serenity/My talks`. |
| The folder has the channel's own name | It takes the playlist's YouTube title, or `Videos` for a followed channel: `Serenity` becomes `Serenity/Latest`. This move goes into its own source, so it is carried file by file, as a shared folder is (`nests`). |
| Two playlists of one channel would get one folder | The second takes its own name, else a number (`planTargets`). |
| The disk spells a folder on the way differently (`serenity`) | The move is refused with `spelled_otherwise`. On a disk that ignores case the files would land in the old spelling, where a reading by exact names misses them. |

**The move into channel folders** (`youtube/placement/run.ts`,
`startPlacement`) runs only when a person asks: **Move into channel folder**
on a playlist, **Move all into channel folders** on the YouTube page
(`POST /api/youtube/placement/move`, with `playlistIds` for some and without
for all), or a rename of a channel's folder. Nothing moves at a start of
SubSmelt or after a check. One run goes at a time. In order:

1. `placementTargets` reads the follows and channels and decides every
   target, with no reading of the disk. A playlist already under its
   channel's folder is marked placed here, so a move a crash cut off after its
   records were rewritten is not offered twice.
2. Before the first wait, every playlist that has a target is held
   (`holdQueuedMoves` in `folder-move-lock.ts`). `folderMoveHolding` and
   `folderMoveOfPlaylist` answer for a queued move as for a recorded one, so
   downloads, translations, transcriptions and notes of those playlists wait
   from this moment until each one's turn.
3. The download and notes folders must be there and not empty where records
   name files in them (`libraryVolumeAway`). If not, nothing moves and the
   report carries the refusal.
4. Each root is asked whether it can hard-link (`linksSupported` writes an
   empty file, links it and removes both). If one cannot, every playlist
   waits with `no_hard_links`. Only **Move without hard links**, after a
   confirm, runs the moves there.
5. Each playlist gets a dry run (`planFolderMove`). One whose dry run is not
   clean waits with its refusals, and its hold is released.
6. `moveFolders` moves the clean ones one at a time through the recorded
   move. It checks the two roots again before every move, and stops at the
   first move that is not `moved`. The rest wait as `not_run`.
7. A moved playlist is marked placed and never offered again, so a later
   rename by hand stays. A playlist followed in this version is marked placed
   at once, whatever folder was chosen, so a new installation has nothing to
   migrate.

A stopped move keeps its record and its playlist's banner; the run does not
choose **Finish with what is there** and does not retry it.
`GET /api/youtube/placement` (event `youtube:placement`) returns `pending`,
the playlists still outside a channel folder with the folder each would move
to (`null` while its channel is not known), and the state of the last run in
this process: `running`, its `refusal`, the titles moved since the start, and
an entry for each pending playlist it touched, with why it waits. The page
shows the banner and its button only while a pending playlist can be moved,
and the mark, the reason and the button of a row only on a pending playlist.
With `pending` empty the page shows nothing about the move.

`PUT /api/youtube/channels/:key/folder` renames a channel's folder. It is
refused for a name another channel uses, for a change of case or spelling
alone, and while a move of one of the channel's playlists is unfinished. It
sets the folder, makes the channel's playlists in the old folder pending
again in one transaction, and starts a run for them: one recorded move for
each playlist.
`PUT /api/youtube/channels/:key/sharing` sets **Share with knowledge base**
on every followed playlist of the channel. A new follow of a channel starts
shared when every followed playlist of that channel is (`sharedByDefault`).
Nothing is stored for the channel, so its heading can never disagree with
its playlists.

`POST /api/settings` refuses a changed `youtube_download_dir` while a move is
recorded or a run is going, because a record names its folders below that
setting.

**The manifest.** A move lists every file it relocates before it renames one:
media, subtitles, translations, notes and correction backups, each with its
path at the old end, its path at the new end, its size and its modification
time (`manifest.ts`, built in `plan.ts`). A follow that has the folder to
itself lists every file below it. When another follow uses the folder (or one
inside it), the move is a split: it lists only this playlist's files, those
whose names carry `[<videoId>].` (`(<videoId>).md` for notes), and a file in a
subfolder stays. Size and time are what a rename within one disk leaves
unchanged and what one `lstat` returns, so thousands of files on a network
disk cost one call each and no file is read. Times compare within two
seconds, because some disks round them when mounted again.

**The classifier.** `classify.ts` is a pure function over the manifest and a
listing of the disk. For each file it asks what holds the old path and what
holds the new one: nothing, the file the manifest listed (same size and
time), or something else (another file, a folder, a link). That gives eleven
states:

| State | Old path | New path |
| --- | --- | --- |
| `old` | the file | free |
| `new` | free | the file |
| `linked` | the file | the same file under a second name |
| `changed_linked` | something else | the same thing under a second name |
| `both` | the file | a second file that looks the same |
| `blocked` | the file | something else |
| `shadowed` | something else | the file |
| `changed_old` | something else | free |
| `changed_new` | free | something else |
| `conflict` | something else | something else |
| `missing` | free | free |

A move is `done` only when every file is `new`, `not_started` only when every
file is `old`, `partial` when each is `old`, `linked` or `new`, and `stopped`
otherwise. A file the manifest does not list never counts: another follow's
files in the new folder, a stray file, a download that arrived. The disk is
read by exact names and without following a link (`disk.ts`), so a change of
case alone works on a disk that ignores case.

**A path is free only when the disk says it is not there.** Of every error a
reading can give, only `ENOENT` and `ENOTDIR` mean "nothing here". Any other
one (a folder that lost its permissions, an I/O error, a stale share) is a
`DiskFault`, and so is a link where a folder is expected. A fault ends the
reading with no listing, so no state, no proof, no cleared record and no
rewritten path can come from it. A new move answers the `unreadable` refusal
(or `symlink`) with nothing changed; a recorded move stops with its record
kept and the failure cause `unreadable` or `link`; the report of a stopped
move sets `blocked`, counts no file and offers only Check again; Forget this
move answers `move_unresolved`. The roots are read the same way: a download
or notes folder that cannot be read refuses a move and a list of moves, as a
missing or empty one does.

Four proofs are types that only a reading of the disk can produce, and the
functions that change records take one as an argument:

- `MovedProof`: every file is `new`. Finish move rewrites the records on it.
- `SettledProof`: every file is `new`, `changed_new` or `missing`, so no
  listed file is left at an old path. Finish with what is there rewrites the
  records on it.
- `BackProof`: every file is `old`. A move that failed drops its record on it.
- `UnmovedProof`: every file is `old`, `changed_old` or `missing`, so no
  listed file is at a new path. Forget this move drops the record on it.

**Renames never replace.** A file moves by getting its new name with `link`,
which fails if anything holds that name, and then losing its old name with
`unlink` (`renameOntoFree` in `disk.ts`). A stop between the two leaves one
file under both names, the `linked` state, which the next run finishes by
taking the old name away after it has read that both names are still one
file. On a disk without links the new path is read first and the file is
renamed only if nothing is there and the reading did not fail; another
program has the moment between the two to put a file there, which the rename
would replace. That window is why "never replaces" is claimed for disks with
links only: the proof after such a move says where each listed file is, not
that nothing was written in between. A whole folder
moves with one `rename` after its new path was read as free: a folder that
turned up there in between is replaced only if it is empty, and a file there
fails the rename. This holds in both directions: putting files back moves
only files that are `new` or `linked`, so a file that took a moved file's old
name stays, and the move stops with its record. Folders a move makes are
made as the rest of SubSmelt makes folders on a share (`mkdirShared`).
`pruneEmpty` removes emptied folders only, checks each with `lstat`, and
never leaves the tree's root; a folder it cannot read or remove stays, which
costs no file and is no failure of the move. Two names are one file when
their device and file numbers match, read as whole numbers (`bigint`), since
a share may number files past what a JavaScript number tells apart.

**Links.** A move never follows a link. A playlist folder that is a link or
is reached through one, a link among the playlist's files, and a link where
the new folder would go are refused by the dry run and by the move with the
`symlink` refusal, which names the link. The check is not only made when the
move is planned. Every reading of a recorded move fails on a link at a folder
it enters, and every step that makes or enters a folder (`makeFolder` and
`assertNoLink` in `disk.ts`: each file's rename in either direction, and a
whole folder's rename) reads the way there before and after it makes the
folder. A link put at the new folder after the record was written therefore
stops the move with the cause `link`, and no file passes through it.

**The steps.** `carry` in `index.ts` runs every move, new or resumed:

1. `buildMove` plans it and gives every refusal: an invalid name, a folder
   another follow uses, a folder an unfinished move of another playlist uses
   (`folder_reserved`), a target that holds files or records, a correction
   backup the move would replace, a link, a source missing from disk with
   records pointing into it, a move of this playlist that did not finish,
   and any work holding one of the files (a download of the playlist, the
   worker's subtitle step or note export, a Whisper run, a translating job,
   an item on the Transcribe page). `POST …/folder/preview` returns the same
   plan as a dry run: file counts, bytes and `refusals`, with nothing
   changed. The Edit dialog's confirm step shows its counts.
2. The intent, with the manifest, is written to `youtube_folder_moves`
   before the first rename: one row for each playlist, keyed by the
   playlist, with both folders in columns of their own.
3. The disk is classified. A `stopped` standing ends the run there: no file
   is touched and the record stays. A move that was only just recorded has
   renamed nothing, so it is dropped again on an `UnmovedProof` and answers
   that nothing changed.
4. Every `old` file is moved, eight at a time with the event loop turning
   between them, and every `linked` file loses its old name. A folder that
   holds only the move's files, with nothing where it goes, moves in one
   rename. Folders left empty are removed; no file ever is.
5. The disk is classified again. `rewriteRecords` and `clearIntent` take the
   proof as an argument. One transaction then rewrites `youtube_videos`
   media, subtitle and note paths (notes through `setNotePath`, which
   journals an `upsert` with `previousNotePath`), `jobs` paths with
   `output_claim`, `llm_usage.src`, Library folder settings and folder
   translations (whole moves only), the follow's folder, and marks the intent
   committed. A stored path whose file stayed in the old folder because the
   manifest never listed it keeps naming the old folder.
6. What is kept outside the database follows: the folders the correction
   rules name in `config.json`, the paths in `transcription-history.json`,
   and the paths in `transcription-no-speech.json` and
   `transcription-unfinished.json` (a rename keeps the modification time a
   video in them is told apart by). Each can be saved again to the same end.
   The intent is deleted only when all were saved. When one cannot be saved,
   the move answers `move_failed` with the cause `unsaved`, the intent stays at
   `committed`, its files stay held, and Finish move (or the next start)
   repeats them all.

A rename or commit that fails puts every moved file back. The intent is then
deleted only on a `BackProof`; otherwise it stays. A committed intent only
goes forward: a rename that fails after the commit leaves every file where it
is. "Finished moving" is logged only after step 6.

A failure carries `path` and a `cause` object (`FolderMoveCause` in
`shared/youtube-folders.ts`): a code the page says in the reader's language,
with the operating system's or the database's own message in `system` where
there is one. The `error` string beside it is the same in English.

**The record is checked when it is read** (`intent.ts`). It carries a
`version`; any other version is unreadable, and the message says which
version the record has. Every file name must be a relative path with no
empty, `.` or `..` part, no absolute form and no NUL, and the record must
name the playlist it is filed under. Its folders must be its playlist's own
(`own-folders.ts`), which also keeps each inside its root: the folder the playlist uses now (the old
one before the commit, the new one after), a destination beside it whose last
part is a valid folder name, the download and notes folders that follow from
those two names by the settings, the same two names in its `source` and
`target` columns, and a whole-folder mode only where no other follow saves
into the folder. A record that fails is unreadable, with its reason as a code
(`FolderMoveRecordFault`): it is never carried out, it is marked stopped at
start instead of stopping the start, and its columns still hold its playlist
and reserve its folders. So a record edited to name a film folder, or another
playlist's folder, moves nothing.

**What a move holds.** One move runs at a time (`folder-move-lock.ts`). It
does not make other work wait. From the moment a move takes the lock until
its record is gone, across restarts, a hold covers its files: every listed
file's old path (in a split, the files whose names carry one of the
playlist's video ids) and everything under its new folder, in the media
folder and in the correction backups; a record that cannot be read holds
both folders whole. The holds are read from `youtube_folder_moves` each time
one is asked for, so there is no second copy to fall out of step. The lock
module imports that reading itself, so a writer that loads only the lock is
told of a recorded move; no entry point has to load the move first.
`folderMoveHolding(path)` and `folderMoveOfPlaylist(id)` are the two
questions, and every writer asks one of them:

| Writer | Where | What happens |
| --- | --- | --- |
| A translation claim | `claimPendingJob` in `db.ts`, from `queue.ts` | The job stays waiting; the next job that is not held is claimed |
| A translation output, the fixes a review writes, the editor, quality Fix | `writeSubtitleFile` in `translator/cue-edits.ts` | Throws `HeldByFolderMove` |
| The editor, a review suggestion applied (one or all), and quality Fix | `refuseOutputInUse` in `routes/job-cues.ts`, which `routes/job-review.ts` also asks | 409 `folder_move_pending`, naming the playlist |
| Review now, a review of a finished translation that waits for the queue | `claimPendingJob` in `db.ts`, from `queue.ts` | The review stays queued; a running one counts as a translation in the busy refusal |
| Transcribe again | `withTranscriptionRun` refuses the run. Between writing the new transcript and removing the old files the item stays on the Transcribe page, which the busy refusal reads, so no move starts or is finished meanwhile | The item fails with the hold's message, before any file is removed |
| Corrections, applied or put back | `rewriteSubtitleFile` in `corrections.ts` | The file's result carries the message |
| A transcription | `withTranscriptionRun` in `transcription/runtime.ts` | Throws `HeldByFolderMove` |
| A note | `exportNoteForVideo` in `youtube/note-export.ts` | `NoteExportError` `folder_move`, 409 |
| The YouTube download and subtitle steps | `youtube/worker.ts` | Videos of the playlist wait |
| The removal of jobs whose subtitle is gone | `removeDeadJobs` in `dead-jobs.ts` | A held job is kept |
| The removal of a job's `.part` and `.part.json`, by a job deleted, cleared, forced or moved to another output | `removeJobPartialOutput` in `job-output.ts` | The files stay and move with the folder, since the move lists them and stops if one is gone |

Work that was already running when the move was asked for is caught by the
busy refusal, read with no wait before the intent is written. The pass that
dates downloaded files and a move wait for each other, and a scan that a
move overlapped walks the library again (`scanner.ts`, `library-scan.ts`).
Jobs and files of other playlists, and of another playlist in a shared
folder, are not held. When a move ends, its route kicks the YouTube worker
and starts the queue for the jobs that waited. Progress goes out as the
`youtube:folder-move` event, and the confirm step and the banner show it as
"Moving files: N of M".

**A move that did not finish.** At start, `resumeFolderMoves` runs the same
`carry` for every record, oldest first, before the server listens. A move
that stays stopped keeps its hold, refuses another move of its playlist,
refuses a move of another playlist or a new follow into its old or new
folder (409 `folder_reserved`, naming the playlist), and refuses unfollowing
its playlist. Other playlists move as usual. The playlist summary carries
`folderMove` (both folder names and the progress while it runs), read
without the disk. `GET /api/youtube/playlists/:id/folder/move` reads the
disk now (`report.ts`): the count of files in each state, the states that
stop Finish move with the first 20 files of each by name and a count, what
Finish with what is there would do, and whether Forget this move is allowed.
While a move is unfinished the playlist's video list does not mark files as
missing, because a file may be in the other folder. The playlist page and
Edit show the report in a banner:

- **Finish move** (`POST …/folder/finish`), offered when every file is
  `old`, `linked` or `new`. It runs `carry` again unless work on the files
  runs.
- **Finish with what is there** (`POST …/folder/finish-as-found`, body
  `{ token }`), for a move that Finish move cannot complete. The confirm
  step lists what it will do, from the report: the files it moves, the
  changed files it keeps, and the files that are gone, by name. It moves
  every `old`, `linked`, `changed_old` and `changed_linked` file onto its free new path, keeps
  a `changed_new` file as it is, and leaves a `missing` file missing: the
  records then name the new folder, where the video shows Files missing. It
  never puts a file back. It runs only when the reading of the disk matches
  the `token` of the report that was confirmed (else 409 `move_changed` with
  the new report), never while two files hold one name between the folders
  (409 `move_competing`, naming them), and never while the download or notes
  folder is missing or empty (`volume_away`). It rewrites the records only
  on a `SettledProof`. Cut short, it leaves the record; a start does not
  finish it without the person, and confirming again does.
- **Forget this move** (`DELETE …/folder/move`). It moves no file and
  rewrites no record. It deletes the intent only on a proof: an
  `UnmovedProof` before the records were rewritten, a `SettledProof` after,
  so by each file's size and time and not by its name. After the commit it
  also runs step 6, and answers `move_failed` when that cannot be saved. For
  a record that cannot be read (`forget.ts`) it needs every file the
  playlist's rows name to be on disk, and no file of the playlist in any
  other folder the record names: its `source` and `target` columns, and the
  folders in its JSON as far as that can be read, in the media, notes and
  backups trees. In a folder other follows use, the playlist's files are
  those under its video ids; in any other, every file. A record that names
  no folder that can be looked into is not forgotten (`unknown_folders`).
  Otherwise it answers 409 `move_unresolved` and names the files, by their
  paths below the media or notes folder.
- **Check again**, which reads the disk again.

**A list of moves.** `moveFolders` in `batch.ts` takes proposed moves, runs
them one at a time through `moveFolder`, stops at the first that does not
finish and returns a report with one entry for each: `moved`, `refused`,
`failed`, `error` or `not_run`. Before every move it starts nothing while the download folder
or the notes folder is missing, empty or unreadable and the records name
files there, which is what an unmounted volume looks like. The move into
channel folders calls it.

`scripts/folder-move-crash/matrix.mjs` kills a built server with SIGKILL at
each point of a whole-folder and a shared-folder move, changes the disk
before the next start, and checks the result, including that the content of
every file is still on disk by its hash; `scenarios.mjs` holds what is done
to the disk and asked of the server after each kill, among them a folder
that loses its permissions before the next start (`unreadableFolder`) and a
kill as Forget this move drops the record (`forgetKilled`); `harness-check.mjs`
breaks a build to show the checks can fail, and `timing.mjs` times a large
move and a claim of another playlist beside it. `mutants.mjs` breaks each
guard of the move in a copy of the source and checks that the tests notice.

SubSmelt never creates the notes folder, so a missing mount shows as an error.

**Share with knowledge base** (`secondBrainExport` on a playlist) lists the
playlist for outside readers. They ask `GET /api/youtube/notes/sync-state`
which playlists are shared, follow the change journal through
`GET /api/youtube/notes/changes` (`note-journal.ts`, `notes-sync.ts`), and
fetch notes from `GET /api/youtube/notes/:videoId` or straight from the notes
folder. `GET /api/youtube/second-brain` is the folder allowlist for tools that
copy whole folders. The switch only changes those lists. SubSmelt copies and
indexes nothing, and turning it off deletes nothing. The in-app guide
(`features/youtube/KnowledgeBaseGuide.tsx`) opens from the Edit dialog, the
Notes page and Settings → YouTube. [second-brain.md](second-brain.md) has the
tutorial and the full reference.

### Convert

The Convert page (`/convert`) converts or translates single subtitle files
(`.srt`, `.vtt`, `.ass`, `.ssa`). The browser uploads a batch to
`POST /api/convert/batches`. `ConvertBatchStore` in
`src/server/convert/batches.ts` writes it to disk and processes files one at a
time, apart from the translation queue, with `translateFile`. A batch holds at
most 10 files of 1 MiB each, the store keeps at most 20 batches, and results
expire 24 hours after they finish. `startConvertBatches` makes the one store
and its one-minute sweep timer, and a later call returns the same store.
[convert-batches.md](convert-batches.md) has the details.

### Corrections

Corrections are find-and-replace rules for terms that keep coming out wrong.
The `correction_rule_sets` setting holds lists of rules, and each list names
the media folders it applies to. Subfolders inherit.
`src/shared/corrections.ts` holds the matching and validation, so the Settings
preview and the server agree.

- Source rules rewrite the source file after a transcript is saved
  (`transcription/runtime.ts`) and when a job starts (`queue/run-job.ts`).
  `translator/engine.ts` also applies them in memory.
- Output rules fix translated cues before the final save.
- `src/server/corrections.ts` rewrites files line by line, so only cue text
  changes. It keeps the file's mtime, because `scanner/task-outputs.ts` uses
  mtime to tell a source from its translation. The transcript cleanup writes
  through the same `rewriteSubtitleFile`. A rewrite of a transcript gives the
  new bytes the old bytes' `transcript_marks` mark, so a corrected transcript is
  still SubSmelt's own; the cleanup's rewrite marks them `cleaned` instead.
- The first rewrite of a file keeps the file as it was in
  `DATA_DIR/corrections-originals/`, at the file's path inside the media
  folder (`correctionOriginalPath`). A file outside the media folder goes under
  `_outside/` with its absolute path. Later rewrites leave that copy alone, and
  a rewrite whose copy cannot be saved does not happen. To restore a file, copy
  its original back over it. A file replaced at the same path, for example by a
  new transcript, keeps the copy of the first one.
- **Fix everywhere** (`corrections-scan.ts`, `routes/corrections.ts`) runs a dry
  run, then applies the rules to files the library scan knows.

[subtitle-corrections.md](subtitle-corrections.md) is the user guide.

### The client

`src/client/App.tsx` defines the routes:

| Route | Page |
|---|---|
| `/` | Library: one row per file, a chip per language (`features/library/`) |
| `/whisper` | Transcribe (`features/whisper/`) |
| `/youtube` | YouTube playlists and notes (`features/youtube/`) |
| `/convert` | Convert (`features/convert/`) |
| `/settings` | Settings, with `languages`, `usage`, and `logs` under it |
| `/jobs/:id` | One job (`features/jobs/`) |

In Settings, every change saves on its own. Structured fields save on Enter or
when they lose focus.

## Reliability rules

These rules decide what SubSmelt does when something it needs fails.

### An outage means wait, with backoff

Work that cannot reach what it needs waits instead of failing. There is one
wait per dependency, `DependencyWait` in `src/server/dependency-wait.ts`: the
Whisper backend (`whisperWait`, `transcription/backend-wait.ts`) and the LLM
connections (`llmWait`, `llm-wait.ts`). Each engine whose work found the
dependency away enters the wait, or joins one under way without first failing
an item. The wait asks the dependency after 1, 2, 5, and then every 10 minutes
(`dependencyRetryDelayMs`), and resumes every engine once it answers. A new
start asks at once, and a Stop leaves the wait. A dependency that goes away
again within 10 minutes of answering continues the same wait and its backoff.

What counts as away (`dependency-unavailable.ts`):

- No answer at all: a refused connection, an unreachable host, a name that does
  not resolve, a TLS or certificate failure, a connection that broke, or no
  answer in time.
- A gateway's 502, 503 or 504 with no error body of the dependency's own. The
  translator's own probe of a connection (`ensureReady` in
  `translator/connection-health.ts`) reads it the same way, so a job whose
  hosts sit behind a proxy that answers 502 waits instead of failing.
- A refused token or key (401 or 403) from either service, or a native
  `/health` answer with `tokenAccepted: false`.
- A native 503 with code `backend_busy` or ScribeCrate's 503 while loading
  its model. A busy backend never counts toward the 3-loss cap.

Any other answer is about the item, which fails as before. The LLM wait asks
each connection for its model list: a local host at `/models`, a cloud
provider at its own models endpoint, which is not billed. Any answer of the
host's own, a refused key included, counts as answered.

Each engine:

- **Translation queue.** When every connection is unreachable, the translator
  throws `DependencyUnavailableError`. The job goes back to `pending` with its
  finished chunks kept, and the run ends and joins the LLM wait. A job that
  saved a chunk before it lost its connections starts the backoff again at 1
  minute.
- **Transcription work.** The runtime checks the selected service before
  recording a file attempt. An outage puts the item back to `queued` and
  joins the Whisper wait. Saving a change to the active connection asks
  the service again immediately. While
  the wait lasts no item starts; the items still running finish or join the
  wait themselves, and the wait's answer starts them again. A loss while more
  than one item ran counts against none of them, since it cannot say which file
  brought the backend down. The runner then runs items one at a time until a
  run succeeds, so the next loss lands on the one file that ran (see the 3-loss
  cap). An item the backend turns away as busy waits without a loss,
  and a run that succeeds meanwhile asks the backend at once instead of after
  the backoff. Cancelling the last queued item, or Stop all, leaves the wait.
- **Convert.** A translating batch that finds no connection keeps its files
  `pending`, shows `waiting_connection`, and joins the LLM wait. A batch that
  only converts runs meanwhile. A waiting batch still counts toward
  `MAX_BATCH_JOBS`. The band says that Convert batches wait and links to the
  Convert page, where Cancel batch (`POST /api/convert/batches/:id/cancel`)
  drops the files not done yet and keeps the finished ones. A batch with no
  finished file is removed at once and frees its place; the last cancelled
  batch leaves the wait. A batch that is translating stops after its file
  under way.
- **YouTube.** The subtitle step checks the backend the same way. A video whose
  backend is away keeps its attempts and looks again after 2 minutes; later
  videos wait without asking. A run that loses the backend after the check
  passed (a proxy's 502, 503 or 504, a refused token, a broken connection, or
  no answer while the PC sleeps) also joins the wait without spending an
  attempt, and counts toward the 3-loss cap. Translations wait in the queue.

`GET /api/queue/status` returns `dependencyWaits`: per dependency, the engines
that wait, since when, the next try, the cause, and the last error. The
sidebar's queue line and the Library's queue band say "Waiting for Whisper
backend" or "Waiting for an LLM connection" in place of "Queue idle", with that
cause (`client/app/dependency-waits.tsx`). The wait logs its start, each change
of cause, and its end. At the first ask after the outage has lasted 30 minutes
(`DEPENDENCY_NOTICE_AFTER_MS`), whatever its causes were, it logs an error once
with the latest cause and the band shows one notice that links to Settings.
Only an answer from the dependency resets that clock. A Start during the wait
asks at once and leaves the backoff where it was.

### Never save source text on a server failure

A cue must end with some text, so a line the model declines keeps its source
text. A server that declines every line is failing, not declining.
`translateOrPassThrough` in `translator/chunk-pass.ts` tells the two apart with
a canary. After a decline, it asks the declining connection to translate
`CANARY_LINE` ("Good morning."). The source passes through only if the canary
translates. Otherwise the job fails, and no file full of source text is saved.
A file may keep any number of declined lines, such as lyrics or lines a
content filter blocks.
The job details drawer (`features/library/JobDetailsDrawer.tsx`) shows how
many lines kept their source text.

### The 3-loss cap

A job that loses every connection 3 times in a row without saving a new chunk
fails instead of waiting again (`CONNECTION_LOSS_LIMIT` in `queue/run-job.ts`).
Transcription work, YouTube videos and Convert files have the same cap: a
file whose run loses the backend 3 times after its check passed
(`BACKEND_LOSS_LIMIT` in `transcription/backend-wait.ts`), or loses every
connection 3 times (`CONNECTION_LOSS_LIMIT` in `convert/batches.ts`), fails
with the cause.
For transcription work a loss counts only against a file that ran alone; a
loss with several files running sends the runner to one file at a time until a
run succeeds.
The cap stops a host that fails only while one job runs on it from blocking the
queue forever. Saving more cues than the job ever held starts the count again.
The count lives in memory, so a restart resets it. Stop, Retry and a forced
re-translate reset it too.

### The GPU gate

`gpu_shared` and `convert_gpu_shared` are both off by default. With
`gpu_shared` on, Whisper and the translation model share one GPU, and
`src/server/gpu-gate.ts` makes them take turns:

- Translation waits while a transcription runs, or while YouTube videos still
  need Whisper. The queue start is held, not dropped.
- The wait ends early when 20 subtitles are waiting to translate
  (`SUBTITLES_WAITING_CAP`), after the current transcription.
- A running translation batch always finishes first. A transcription waits
  for it and is never the reason a batch aborts.
- With `convert_gpu_shared` also on, a translating Convert batch takes the GPU
  in the same way.

Even with `gpu_shared` off, `llmBusyWithTranscription` moves a local
connection to the back of the order while its host is transcribing. The
translator checks it before each chunk.

## Configuration

### config.json settings

`src/shared/settings.ts` lists all 50 settings with their kind (string,
secret, flag, int, enum, or JSON) and bounds. The server validates a
save against that table, and the client reads numeric bounds from it.
`config.ts` holds the defaults.

- At boot, SubSmelt logs the saved keys it does not read and drops them at the
  next save.
- If `config.json` cannot be parsed, SubSmelt copies it to
  `config.json.broken-<time>` and refuses to save settings until the operator
  fixes or replaces it.
- Each save that changes `config.json` first copies the version it replaces to
  `CONFIG_DIR/config-backups/config-<UTC time>.json` and keeps the newest 10
  (`CONFIG_BACKUP_COUNT`). A save that changes nothing writes nothing.

### List settings and stale saves

`llm_connections`, `correction_rule_sets` and `scan_profiles` each store a whole
list as one JSON value (`LIST_SETTING_KEYS` in `routes/settings-tasks.ts`: every
JSON setting). A save replaces the whole list, so a tab that loaded an older
list would undo what changed since. Tasks and playlists are rows with their own
routes, which change one row at a time, so they carry no list revision.

- `GET /api/settings` returns `_revisions`, a hash of each list's stored value.
  A save sends the revision each list was edited from in `_base_revisions`.
- A list whose base is missing or old, and whose value would change, is refused
  with `409 changed_elsewhere` and the current value (keys redacted) with its
  revision. Nothing in the request is written. A request with no
  `_base_revisions` comes from a page loaded before revisions: its other
  settings are written, and the 409 tells the person to reload the page.
- The client merges its edit into the current list (`rebaseList` in
  `src/client/lib/list-merge.ts`): items by id, objects field by field, plain
  arrays as sets. It retries once. The edit is held when both sides changed
  the same field, an edited item was deleted on the other side, both sides
  reordered the list, or both changed a rule's `languages` and one of them
  went between empty (every language) and some languages. Settings shows a
  held edit with **Save mine** and **Discard mine**, and the corrections
  drafts show the same notice.
- A connection's `provider`, `endpoint` and `apiKey` merge as one unit, so a
  typed key is never sent with an address changed elsewhere. A typed key
  differs from the redaction marker. Because the server shows a saved key
  only as the marker, a key replaced elsewhere looks unchanged, and a key
  typed here wins unless the other side changed the provider, endpoint or key
  as GET shows them.
- The Settings form keeps each list edit's base (`bases` in `settings-form.ts`).
  The Library's folder corrections and the Fix dialog save through
  `saveListSetting` in `api.ts`.
- Scalar settings have no revision. The last save wins.

### Secrets

The secrets include the three speech tokens (`whisper_backend_token`,
`scribecrate_backend_token` and `lemonade_backend_token`) and each API key inside `llm_connections`.
The active speech token uses the legacy `transcription_backend_token`
key on disk for rollback. Secrets live in plaintext in
`config.json`, which `config.ts` writes with mode 0600. The copies in
`config-backups/` hold the same secrets, also with mode 0600, in a 0700
folder.

- `GET /api/settings` returns each secret as a redaction marker, and a save
  that sends the marker back keeps the stored secret.
- A saved secret belongs to the server it was saved for. A save that moves
  either speech URL to another origin must set or clear its token.
  The Settings form sends `_speech_token_urls` keyed by the token field.
  The server checks the expected address against the saved or newly submitted
  URL so an older tab cannot overwrite another server's key.
- A connection gets its stored key back only when its provider and endpoint
  origin match the saved ones (`sameKeyServer` in `connections.ts`). Otherwise
  the key becomes empty.
- `log-redaction.ts` removes saved secrets, auth headers, and keys in URLs from
  every log message and its metadata before the logger writes it.

### How to add a setting

1. Add the key and its kind to `SETTINGS` in `src/shared/settings.ts`.
2. Add its default to `DEFAULT_SETTINGS` in `src/server/config.ts`. The
   writable allow-list (`WRITABLE_SETTING_KEYS`) is built from
   `DEFAULT_SETTINGS`, so a key without a default cannot be saved, and
   `loadConfig` drops it.
3. For a setting the UI shows, add it to `ClientSettings` in
   `src/client/features/settings/settings-model.ts`, add its control to its
   section in `src/client/features/settings/sections/`, and add its strings to
   all 10 locales (`locale-coverage.test.ts` checks that they match).

A list whose items other rows point at, as tasks and playlists are, belongs in
a table with foreign keys, not in `config.json`.

### Migrations

There is no migration framework. `db.ts` and `youtube/store.ts` create their
tables with `CREATE TABLE IF NOT EXISTS`, then read `PRAGMA table_info` and run
`ALTER TABLE ... ADD COLUMN` for each missing column. To change the schema, add
another guarded `ALTER TABLE` there. SQLite cannot add a foreign key to a
table, so `rebuildTable` (`table-rebuild.ts`) copies the table into the new
shape, keeping its indexes and its `AUTOINCREMENT` counter. Run it inside
`transactionCheckingForeignKeys`, which turns foreign keys off for the copy.
Before it commits, a row that names a missing parent is repaired as the key
would have handled the parent's delete: a `SET NULL` column is cleared (a job
whose folder batch is gone keeps running outside it), any other row is
removed. Each repair is logged.

`loadConfig` in `config.ts` migrates `config.json` as it loads. It merges
defaults, drops unknown keys, moves the old single-connection settings into
`llm_connections`, and standardizes task language codes. At startup,
`folder-settings.ts` moves the old folder-rule keys into the `folder_settings`
table.

Tasks and playlists moved out of `config.json` at the first start of this
version (`migrate-list-tables.ts`, called from `config.ts`; the copies and the
disk checks are in `upgrade-rollback.ts`):

1. When the database has not recorded the move (`schema_migrations` has no
   `list-tables` row) and holds something to move, it first checks the free
   space in the data folder. The move peaks at the rollback copy plus each
   table still to rebuild (`jobs`, `translation_batches`, `youtube_videos`,
   each until it has its foreign key, sized from `dbstat`) written twice: once to the write-ahead log and once to new pages
   while the old table still holds its own. It asks for 1.1 times that. If it
   is not free, it logs the sizes and refuses to start, before writing
   anything. Running on without the move would leave the app with no task
   table to read. Measured, the estimate was 14% above the peak on a 43 MB
   database that was mostly jobs (103 MB extra at the peak) and 32% above it
   on a 471 MB one (966 MB extra). A disk that fills during the move anyway
   (`SQLITE_FULL` or `ENOSPC`) rolls the transaction back and stops with the
   same message; the next start with room finishes it.
2. It copies `config.json` to `config.json.pre-tables.bak` and the database to
   `subsmelt.db.pre-tables.bak` (`VACUUM INTO`). With no `config.json`, only
   the database is copied and the log says there was none. When copies exist
   and still hold this state (same `config.json` bytes, same row counts and
   newest ids and times in jobs, batches, folder settings and baselines,
   videos and playlist items), as after a crash before the commit, they are
   kept. When the state differs, as when the user went back to 1.0.0 by
   restoring the copies and used it, new copies go to
   `<file>.pre-tables.<time>.bak`, so every rollback point stays. The two
   copies of one point share a suffix, and a new point takes a suffix neither
   file has: a copy the user deleted from one pair never makes the other
   file's old copy count as this point's. The log says when a copy already
   stood at a name and was kept.
3. One transaction adds the tasks with their ids, the follows in their order, the follows' and folders' task choices,
   rebuilds `jobs` and `translation_batches` with their foreign keys, and
   records `list-tables`. A task id given as a numeric string ("5") counts as
   the number. An id listed twice keeps its first entry and logs a warning. A
   listed task never replaces a row already in `tasks`, and a listed follow
   never replaces a playlist the database already follows, one saved while
   `config.json` could not be read: the log names it, and it stays in the copy.
   - With a task list in `config.json`, rows that name a task the list does
     not have are a deleted task's leftovers and are removed, and the log
     counts them. A folder whose every choice was such a task, and that
     inherits everything else, loses its record. A task entry too broken to
     read is left out (it stays in the copy), but rows naming its id are kept
     under a placeholder.
   - With no task list (no `config.json`, or an unreadable one replaced from
     Settings), no row counts as a leftover. Each task id that jobs, folder
     batches or folder choices name, and `tasks` lacks, comes back disabled
     and marked `restored` (a column), named "Restored task 5" with code
     `task5`. Its language is never guessed from output names, because ".spa.hi.srt"
     reads as Hindi and a guess could write the wrong language under the
     right name. With nothing named, a first start gets the default English
     task.
4. Then `config.json` is saved without `tasks`, `_next_task_id` and the
   `youtube_playlists` setting, the write-ahead log is truncated, and the
   database is compacted (`VACUUM`) when twice its live size is free. The rebuild otherwise leaves the old tables'
   pages free inside the file: on the 1.4 GB test database the file stayed at
   2.2 GB, and `VACUUM` took 2.8 s and brought it to 0.9 GB.

A crash before step 3 commits leaves both files as they were, and a crash after
it leaves only step 4, which the next start does. Every start, and the move
itself, keeps the `tasks` sequence above each id that `_next_task_id`, a job,
a folder batch or a folder choice names (`reserveTaskIds`); once the move is
recorded, a start skips that scan of the jobs, as `AUTOINCREMENT` and the
foreign keys then keep ids apart. A task added after a task was deleted so
never takes over another task's jobs. An unreadable `config.json`
postpones the move until the user replaces it from Settings; the copy then
keeps the unreadable file. Until then no task can be added
(`taskCreationRefusal`): the Languages page, one-off and folder translations
get 409 with "Fix config.json first", because a new task could take the id of
one only the unreadable file describes, and a follow or folder naming that id
would use it once the file is fixed. If `config.json` holds the lists again once the
move is recorded, as running 1.0.0 on the moved database makes it, the
database wins: both files are copied to `<file>.pre-tables.<time>.bak` and the
lists are taken out of `config.json`. Later in the same start, `YoutubeStore`
rebuilds `youtube_videos` with its foreign key, giving every playlist its
videos name a row first. `migrate-list-tables.test.ts` runs the move on the
0.9.17 and 1.0.0 schemas in `src/server/testdata/`, including a hard kill
before the commit, a missing and a broken `config.json`, a re-upgrade after
going back, and a full disk.

A task marked `restored` has no language to translate into, so it translates
nothing until an edit changes its name, which clears the mark. The move sets
its waiting jobs to error. Two triggers on `jobs` keep any of its jobs from
waiting or running: an insert fails (`createJob` logs and skips it) and an
update to pending or translating leaves the row as it was (so a retry, force
or bulk retry changes nothing; the single-job routes say why). The scanner
leaves it out even where a folder chose it, one-off and folder translations
refuse it and never reuse it by its code, and the Languages page marks it.
`rebuildTable` carries a table's triggers over with its indexes.

`createJob` skips, with a log line, a job whose task was deleted while the
work that asked for it waited (a YouTube download, a scan). It returns no
change, so its callers count nothing queued. A YouTube video then records no
translate route for that task, and a folder translation whose task was deleted
while the folder was planned is refused with 409.

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT`, `HOST` | `3000`, `0.0.0.0` | Listen address |
| `TZ` | `UTC` | Time zone for logs |
| `CONFIG_DIR` | `./config` (`/app/config` in Docker) | Where `config.json` lives |
| `DATA_DIR` | `./data` (`/app/data` in Docker) | Database, logs, and queued work |
| `MEDIA_DIR` | `/media` | The library root |
| `NOTES_DIR` | `/notes` | The folder YouTube notes are written to |
| `CONVERT_BATCH_DIR` | `DATA_DIR/convert-batches` | Convert batch storage |
| `PUID`, `PGID` | unset, so root | `docker-entrypoint.sh` drops to this user |
| `SUBSMELT_ALLOWED_HOSTS` | IP addresses and `localhost` | Host names SubSmelt answers to |
| `SUBSMELT_FFMPEG` | `ffmpeg` | The `ffmpeg` for audio packing and subtitle extraction |
| `SUBSMELT_FFPROBE` | `ffprobe` | The `ffprobe` that lists a video's subtitle tracks |
| `SUBSMELT_YTDLP_BIN` | `DATA_DIR/bin/yt-dlp`, then the image's copy, then `PATH` | The `yt-dlp` binary |
| `TRANSLATION_REQUEST_TIMEOUT_MS` | `300000`, at least `5000` | LLM request timeout where `request_timeout_s` does not apply |

Connections and the transcription backend come only from Settings. If
`LLM_ENDPOINT`, `API_KEY`, `MODEL`, `WHISPER_BACKEND_URL`, or another variable
in `RETIRED_ENV_VARIABLES` (`config.ts`) is set, SubSmelt logs a warning and
ignores it. `SUBSMELT_BASIC_USER` and `SUBSMELT_BASIC_PASSWORD` stop startup
instead, because SubSmelt has no Basic authentication (`createIngressGuard`).

### Host allow-list and access

SubSmelt has no login. `createIngressGuard` in `src/server/cross-site-guard.ts`
answers only to Host headers in `SUBSMELT_ALLOWED_HOSTS`. Unset, it answers only
to IP addresses and `localhost`, which blocks DNS rebinding. The variable takes
a comma-separated list of exact `host:port` names and replaces the default, and
a malformed list stops startup. `crossSiteGuard` refuses cross-site browser
writes. `docs/security.md` is the operator guide.

The Whisper backend binds `0.0.0.0:8001` by default. Set
`SUBSMELT_WHISPER_TOKEN` on the backend and the same value in **Backend token**
in Settings.

## Where things live

```
src/shared/            Types and tables both halves import: settings,
                       corrections, charset detection, YouTube types.
src/server/
  index.ts             Express app, route mounting, boot order
  config.ts            config.json settings, and the task functions over SQLite
  db.ts                SQLite schema and job queries
  migrate-list-tables.ts  The move of tasks and playlists from config.json
  table-rebuild.ts     Rebuilding a table to add a foreign key
  upgrade-rollback.ts  Copies for going back, and the disk checks, around that move
  queue.ts             The translation queue and its worker slots
  queue/               One job's stages (run-job.ts) and the live run's state
  translator/          translateFile and its parts: chunks, fallback, prompts,
                       untranslated-line retry, SRT/WebVTT/ASS parsers
  scanner.ts           walkLibrary
  scanner/             The scan's steps: walk, index, intake, plan
  library-scan.ts      scanAndEnqueue: scan, hold, enqueue
  transcription/       Backend client, runtime, work runner
  youtube/             Store, worker, lanes, yt-dlp, sync, notes
  convert/             Convert batch store and engine
  embedded/            Subtitles inside videos: find, choose, extract, queue
  routes/              HTTP route registration and request validation
  gpu-gate.ts          Turn-taking between Whisper and translation
  corrections.ts       File rewriter for correction rules and the transcript
                       cleanup; keeps originals
  transcript-marks.ts  Which subtitle contents SubSmelt's Whisper wrote
  watcher.ts           Scheduled scans
  sse.ts               Event broadcast
src/client/
  App.tsx, app/        Routes, shell, navigation
  features/            Pages and Settings sections by feature
  hooks/               Queries, mutations, the SSE stream
  ui/                  Primitive components
  i18n/, locales/      Translation runtime and 10 interface languages
backend-whisper/       FastAPI backend: app/, tests/, packaging/
scripts/               Dev runner, state backup, CLI client (subsmelt.mjs)
tests/browser/         Playwright tests
```

## Run, test, and release

Use a Node version in the `engines` range. `better-sqlite3` is a native module,
so a shell on another Node version fails with `NODE_MODULE_VERSION` errors.

```bash
npm ci
npm run dev            # server (tsx watch) and the Vite dev server
npm run lint           # Biome, then the three typechecks
npm test               # node:test over src/**/*.test.ts(x)
npm run build          # typecheck, vite build, then tsc for the server
npx playwright install chromium
npm run test:browser   # builds, then runs tests/browser/
```

`npm run typecheck` checks three TypeScript projects: the client
(`tsconfig.json`), the server (`tsconfig.server.json`), and the browser tests
(`tsconfig.browser.json`). `vite build` does not typecheck.

Component tests (`*.test.tsx`) server-render a page with seeded query data
through `src/client/test-render.tsx`. They see only the first frame: no effects
and no clicks. Anything that needs a click belongs in `tests/browser/`.

Test files run in parallel, each in its own process. `db.ts`, `config.ts` and
`logger.ts` read `DATA_DIR` and `CONFIG_DIR` once, at import, so a test file
whose imports reach them imports `src/server/scratch-state.fixtures.ts` first,
or sets both folders before a dynamic import. `npm test` fails when a run
created or changed the checkout's own `./data` or `./config`. A test whose
subject is logic rather than a timer moves a mocked clock (`t.mock.timers`)
instead of waiting. Browser tests run on parallel workers, each test with its
own server, port and scratch folders (`tests/browser/fixtures.ts`).

For the backend, run these from `backend-whisper/`:

```bash
python -m pytest tests -q
ruff check . && ruff format --check .
```

`.github/workflows/ci.yml` runs the app on Node 26.0.0 and the latest Node
26, the browser tests, the backend's Ruff and pytest, and an image
build for amd64 and arm64. [RELEASING.md](RELEASING.md) covers tags,
workflows, and app-only releases. [backup-restore.md](backup-restore.md) covers
`npm run backup` and `npm run restore`.
[processing-workflows.md](processing-workflows.md) covers the CLI client.

## Known limits

[TODO.md](TODO.md) lists the open items. These limits are the most likely to
surprise a new maintainer:

- SubSmelt has no authentication. Keep it on a trusted network or behind an
  authenticating proxy.
- The outage rule covers only the translation queue.
- The work key does not include the model, so a job resumed on another
  connection can mix two models' wording in one file.
- GPU paths are tested only on real hardware, because CI has no GPU.
- The Windows installer is unsigned.
- Two tracks of a video that get the same file name, such as two plain English
  ones, cannot both be saved: the second is refused until the first file is
  renamed.
- On a share without hard links, a crash at the moment a subtitle gets its name
  can leave an empty file, which a scan reads as a finished subtitle.
