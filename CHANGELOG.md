# Changelog

All notable changes to SubSmelt. The app ships as `v<version>`. When the
Whisper backend changes, its Windows installer and macOS app ship together
under `whisper-v<version>` with the same version number.

## [Unreleased]

### Added

- **Transcript cleanup before translation, off by default.** Turn on Settings → Translation Engine → Advanced → Transcript Cleanup, and a translation job whose source is a transcript SubSmelt made with Whisper first has the LLM fix the transcript's speech-recognition errors in the file: misheard words, names, homophones and punctuation. The folder's Corrections terms, and the series glossary when Series-Wide Memory is on, go with each request as spellings to keep. The number of cues and their timings never change, nor the line breaks inside a cue, ASS `\N` included. An edit may change at most 40% of a line's characters, at least two (one in Chinese, Japanese and Korean) and always fewer than the line has, so a short line is never replaced whole; this limits how much a line may change, not what it means. When the LLM answers a part of the transcript with something other than a list of edits, SubSmelt asks for that part again up to two more times, each time at a higher temperature, so the request is not the same. When no connection answers at all, SubSmelt does not ask again, so a stalled connection holds the job up for one request timeout. Either way, a part left without a usable answer keeps the whole transcript as transcribed, and the next job tries again. The first original is kept in `DATA_DIR/corrections-originals/`. A subtitle SubSmelt did not transcribe, or a transcript edited since, is never changed. A transcript is cleaned once, so a second language and a resumed job translate the same text; when Whisper writes it again, it is cleaned again. Turning the option on for a stopped job starts its translation over when the cleanup then fixes its transcript, because a job resumes only from chunks saved for the same source file contents. The job details and the log say how many lines were fixed, or why the file was skipped, and Usage counts the requests as *Transcript cleanup*.
- **Subtitle quality checks, off by default.** Turn on Settings → Translation Engine → Advanced → Subtitle quality checks, and a finished translation counts the cues that go by too fast to read, overlap the next cue, stay on screen too briefly, or hold a line too long for one row. The job details show the count by kind and how many of them Fix can correct, and say what the rest need instead: a shorter translation in the preview, or new timing in a subtitle editor. The preview marks each flagged line with its reason. Fix corrects them by rule, with no LLM: it moves end times into the free time before the next cue and breaks a long line into at most two lines at a word boundary (in Chinese and Japanese, where the built-in word segmenter ends a word). It never changes the words or the source subtitle, and a second Fix changes nothing. The limits follow the Netflix timed-text style guides: their own for Chinese and Cantonese, Japanese, Korean, Thai, Hindi, Russian, Hebrew and Vietnamese, and the English guide's for every other language. The checks cover SRT and VTT outputs.
- **YouTube: a guide to how other tools read shared notes.** **How other tools read these notes** opens a panel from the Notes page, from the knowledge-base switch in a playlist's Edit dialog, and from Settings → YouTube. It shows which playlists are shared with their note counts, flags a shared playlist whose folder also holds notes of a playlist that is not shared, shows where the notes folder is and whether SubSmelt can write to it, and both ways to read the notes: from the folder, or over the HTTP API with this server's address filled into copyable `curl` requests. It lists the four steps a tool repeats to stay in sync, says what turning a playlist off does, and says plainly that SubSmelt has no sign-in. [docs/second-brain.md](docs/second-brain.md) now opens with a five-minute tutorial.
- **Settings → YouTube lists the playlists shared with the knowledge base,** each linked to its page, or says how to share one.

### Changed

- **YouTube: the knowledge-base switch says what it does.** "Enable for knowledge base" is now **Share with knowledge base**, and its tag and filter read **Shared with knowledge base**. The hint no longer says that sharing is for a future sync. It says that notes are written for every playlist either way, that a shared playlist is listed for outside tools that ask which notes to read, that turning it off makes those tools stop, and that nothing is deleted on either side.
- **YouTube: the Notes page says where notes live.** Under its title it names the notes folder and how many playlists are shared. On a phone it shows the folder on one line, cut in the middle when it is long, and the guide shows the whole path. "Export blocked" is now **Not saved**. A line under the filters says what each one means, which unsaved notes SubSmelt keeps retrying, when **Run again** is needed, and links to the notes folder setting. On a phone that line shows once a note is not saved or the **Not saved** filter is on, so the first notes stay on screen.


### Fixed

- **Library: a deleted subtitle no longer leaves a translation behind that blocks the new one.** After you deleted a wrong transcript and its translation and transcribed again under another language (`Show.kor.srt` replaced by `Show.jpn.srt`), the Library still listed the deleted subtitle with its language Done, the new subtitle read Skipped, and Translate answered that another job owned the file. A scan now removes the finished or failed job of a deleted subtitle, so the new subtitle is translated under the folder's rule, or offers Translate in a folder that waits for you. The scan's message says how many jobs it removed. Refresh already shows this before the scan, and Translate works right after Refresh. A translation that is still on disk stays as a file and counts as the new subtitle's translation.
- **A job is removed only when its subtitle is certainly deleted.** The scan must have read the subtitle's own folder, the folder must still hold something, and the disk must answer "no such file" for the subtitle. Nothing is removed while a folder is empty, which is what an unmounted share looks like, while a folder is absent, which is what a wrong or half-attached disk looks like, when the disk answers with an error, or when the scan could not read every folder. The scan removes no job in the YouTube download folder or in excluded folders. There, and before the next scan elsewhere, the job of a deleted subtitle goes only when a new job needs its output name and the translation is not on disk either.
- **Library: each folder remembers its sort.** The sort you picked lasted only as long as the link in the address bar: it followed you into every other folder, and was gone once you left the Library or opened it in a new tab. Each folder, All files and the YouTube download folders included, now keeps the sort last picked in it and opens with it again, after a reload and in a new tab too. A folder you have not sorted opens A to Z. A link that names a sort still shows that sort, without changing what the folder remembers. The choice is kept in this browser, so another device has its own.
- **Copy buttons work when SubSmelt is opened over plain HTTP.** Browsers offer the clipboard API only on HTTPS and localhost, so copying in the subtitle preview failed at a LAN address such as `http://192.168.1.10:3000`. Copy now falls back to the browser's older copy command there.
- **The read-only line under a note says what it means in every language.** In the nine translated locales it read "Saved · Notes" instead of saying that the note is generated, read only, and can be replaced by a re-export.

## [1.0.1] — 2026-12-08

App only: keep using the Whisper backend **whisper-v1.0.0**.

### Changed

- **SubSmelt runs on Node.js 26.** The Docker image is built on `node:26-slim`, Node 26 being the current LTS line, supported until April 2029; Node 22 support ends in April 2027. Running from source now needs Node 26: `package.json` allows `>=26 <27`, and `npm ci` refuses Node 22 and 24.

### Fixed

- **Library: files in the YouTube download folder sort by date.** "Date modified: newest first" and "oldest first" listed them in the same A to Z order, because the scan skips that folder and their rows had no date. These files now sort by their YouTube upload date, the date SubSmelt gives each download, and fall back to the subtitle's date when the download is gone, the same way a file with a video sorts by the video's date in every other folder.
- **A language change no longer lets a re-translate replace a file it was not asked to replace.** A re-translate still waiting, or failed and retried, when its language's target changed was still forced, so it wrote over the file of the new language, even when that file was hand-made or was the subtitle it translated from. Such a job now skips a file already there. A job whose output would be its own source subtitle never runs: it stops with an error that says so, forced or not.
- **Editing or deleting a language that is gone answers 404.** A page left open after the language was deleted elsewhere reported its edit as saved.
- **YouTube: a video is Done only when its files are on disk.** A done video whose downloaded file is gone shows "Files missing", and one whose planned translation was never written, because its waiting job was deleted, shows "Not translated" instead of "translated". Both sit under Needs attention, the playlist page counts each kind, and Run again downloads or translates what is missing.
- **YouTube: a download folder that is not mounted is reported.** When the download folder lies inside the container's own filesystem rather than on a mounted folder, its files are lost when the container is recreated. The YouTube page now says so and names the folder, a playlist whose folder it is says "not mounted" beside its folder, and the log records one error for the folder at its first download. A folder counts as mounted when a volume is mounted at it or at any folder above it. Downloads still go ahead.
- **YouTube: errors name the file in full.** A path in an error was cut at its first space, as in `stat '[path] Playlist Downloads[path] Demo：…'`. A file in the media folder is now shown by its path in that folder, as in `YouTube Playlist Downloads/AI/Demo….m4a`, and any other path is hidden whole.
- **YouTube: a video with no speech is skipped, not failed.** It shows under Skipped with the reason "No speech found". Videos an earlier version failed for that reason move there too.
- **Library: files in the YouTube download folder show what is on disk.** Rows there come from jobs, because the scan skips that folder, so a translated download stayed Done after its files were deleted. A file whose subtitle is gone no longer has a row, and a language whose translation was deleted now reads as not translated, the same as in every other folder. Translate on such a language queues it again, where it used to answer that the file was already translated.
- **Downloaded subtitles keep their names.** Download and Download bilingual SRT in the preview replaced every letter outside A to Z with an underscore, so `015 宁静工程….fra.srt` saved as `015______….fra.srt`. The download now carries the full name. A name with `'`, `(`, `)` or `*` lost those letters in Chrome and Edge, and now keeps them too.
- **An unknown API address answers 404.** A request to an `/api/` path no route serves returned the app's web page with status 200, so a script or a stale client read HTML as success. It now gets a 404 with a JSON `error`, like the API's other errors.
- **Library: a folder that is not scanned says so.** With a folder's Scanned switch off, its header still said "Automation: auto-translates new subtitles", offered Translate folder, and the empty list said only "Nothing here yet". The header now says "Not scanned" with a link to turn scanning on in Sources & Monitoring, offers neither, and the empty list explains why it is empty.
- **A restored language with no language set is no longer offered to translate into.** Translate folder, Translate on a file, and a folder's extra languages listed "Restored task 4" beside your other languages. Picking it queued translations that failed with a Retry that could not succeed. These places now leave it out, name it, and link to Languages, where an edit gives it a language.
- **Languages page: a language deleted in another tab leaves the list.** Deleting it again now counts as done instead of showing the server's untranslated "Translation task not found". Switching it on or off or saving it says it was deleted elsewhere and reloads the list, where before the switch did nothing and the card stayed.
- **Languages page: cards read in your language and show the switch state.** The input language read "Automatic" in English in every locale, and the switch said "Enabled" while it was off. It now says "On" or "Off".
- **Languages page: Translate to lists a language once.** A language saved with a code the catalog does not use (such as `de` for German) was listed twice. That entry now shows its code, as in "German · de".
- **The subtitle preview asks before it drops your edits.** Escape, the close button or a click outside closed it and lost every unsaved edit. With edits pending it now asks whether to discard them.
- **The file panel names the real reason a subtitle has no languages.** A subtitle without a video, in a folder that skips such subtitles, said to add a language under Settings > Languages even when the folder had some. It now says the folder skips subtitles without a video and opens that folder's settings.
- **On a phone the Library's language filter is no longer cut off on load.** The status chips scrolled to show the selected chip, which pushed "All languages" partly off screen. The first chip now keeps the row at its start.
- **The scan dialog counts folders by their path.** "Show A/Season 1" and "Show B/Season 1" were counted as one "Season 1", and files at the top of the media folder were listed under the folder's own name. They are now counted apart, and the top is called "Media folder".
- **The pin button no longer covers a folder's count.** On hover the count moves aside for it.
- **Settings pages no longer request a missing stylesheet.** The switch polyfill asked for `/assets/input-switch-polyfill.css`, which the build did not include. The build now ships it there.
- **Labels say what they do.** "Do nothing" for a folder with no usable subtitle now reads "Ask me", as on the Transcribe and Sources settings. The Library's "Upload file" button, which opens Translate a file, is now "Translate a file…". The sidebar's theme button shows "Theme: System" instead of only "System".

## [1.0.0] — 2026-12-08

SubSmelt 1.0 focuses the app on what it is used for. Failures now wait or show themselves instead of going quiet, and a translation never saves source text because a server failed.

### Upgrading from 0.9

- **The first start moves your translation languages and followed playlists into the database.** Before it changes anything, it copies `config.json` to `config.json.pre-tables.bak` in the config folder and the database to `subsmelt.db.pre-tables.bak` in the data folder. Keep both until you trust the upgrade. If there was no `config.json`, only the database is copied. The upgrade needs room for that copy and for rewriting the jobs table twice. If the data folder has less free space than that, SubSmelt does not start, says how much it needs, and changes nothing. A disk that fills up during the upgrade anyway stops it the same way, with nothing changed. Afterwards the database is compacted when there is room.
- **Nothing is removed because a list was missing.** Jobs, folder batches and folder or playlist choices that name a language your `config.json` no longer lists, deleted before this version, are removed, and the log counts them. If `config.json` is missing, or was unreadable and you replace it from Settings, every language the database still names comes back disabled as "Restored task 5", with its jobs and choices, marked on the Languages page. SubSmelt does not guess its language from subtitle names, since a name such as `.spa.hi.srt` could be read as the wrong one. It translates nothing, and its waiting jobs are set to error, until you edit it and give it a language. Then retry them. When you retry or re-translate selected jobs, the log says how many such a language kept back. While `config.json` cannot be read and the upgrade has not run, no language can be added: the Languages page and one-off translations say "Fix config.json first", because `config.json` still holds your languages and a new one could take a number a playlist or folder names. A playlist you follow while the file cannot be read keeps its settings when you fix the file by hand; the log names the follow it kept. A language id written as `"5"` counts as 5, and an id listed twice keeps the first entry and logs a warning.
- **Each rollback point keeps its two copies together.** If you delete one copy of a pair, the next upgrade writes a new pair rather than taking the remaining copy as its own, and the log says when a copy was kept as it was.
- **Going back to 0.9.17 needs both copies.** 0.9.17 reads its languages and playlists from `config.json`, which no longer holds them. Without the copies it starts with only the default English language, cannot load folder settings, and cannot create jobs. To go back, stop SubSmelt, put `config.json.pre-tables.bak` back as `config.json` (or delete `config.json` if there was no copy) and `subsmelt.db.pre-tables.bak` back as `subsmelt.db` (delete `subsmelt.db-wal` and `subsmelt.db-shm`), then start 0.9.17. 0.9.17 then leaves videos waiting for an upload date skipped until you pick them by hand. Changes made since the upgrade are lost. When you start this version again, it copies both files again first, to `<file>.pre-tables.<time>.bak`, so you can go back to what 0.9.17 left as well. If 0.9.17 ran on the upgraded database instead, this version keeps its own lists and copies what 0.9.17 wrote the same way.
- **Settings are the only source of configuration.** The environment variables listed under Removed are ignored, with one warning in the log. Enter those values in Settings.
- **Built-in Basic authentication is removed.** If `SUBSMELT_BASIC_USER` or `SUBSMELT_BASIC_PASSWORD` is set, SubSmelt refuses to start and says why. Put an authenticating reverse proxy in front of it if you need a login.
- **Hosts.** With `SUBSMELT_ALLOWED_HOSTS` unset, SubSmelt answers only to IP addresses and `localhost`. To open it by a host name, add that name to `SUBSMELT_ALLOWED_HOSTS`.
- **Transcription uploads only.** The Whisper sidecar compose files, path mapping and the shared-folder transport are gone. The backend's own check stops a run when RAM is low.
- **Fixed settings.** These are now fixed values, the ones every install used. A config with another value runs with the fixed one, and the startup log names each such setting once with its old and fixed value. They leave `config.json` at the next save.
  - chunk size 20
  - analysis sample 500 lines
  - fallback temperature 0.3 (a connection's own temperature still applies)
  - tool calls off
  - no extra instructions
  - auto-translate on (a folder set to **Waits for you** still waits)
  - the video and subtitle extensions
  - scan mode Recursive: Root only and Selected folders are gone, with the folder picker. A scan covers the whole media folder except the excluded folders, which the folder cards' **Scanned** switch still sets. A config set to Selected folders now scans the whole media folder. A scan profile keeps only its excluded folders.
  - Preferred Chinese Traditional (Taiwan): `.chi` is Traditional and Simplified is `.chs`.
  - transcription: compute type int8, output SRT, 42 characters a line, 6 seconds a cue, VAD on, and the backend's own low-RAM check (no **Run anyway**). The Whisper page loses its Format and Compute choices. A history retry still runs with the format and compute type of its attempt.
  - one transcription at a time.
  - a request timeout of 30 minutes, or 1.25 times the media's length when that is longer, for every run. Before, only YouTube videos got more than the setting.
  - the notes folder `/notes`. The Docker volume decides where it is on the host. Settings shows it and whether it is mounted and writable.
- **Old settings** are dropped from `config.json` at the next save. A config from before saved connections keeps its LLM setup.
- **YouTube.** A playlist that used **Added since** loads as **Posted since** the same date.
- **Compose file.** Add `init: true` to your own compose file, so `docker stop` ends SubSmelt at once.
- **The YouTube download folder.** Make sure it is on a mounted volume (Settings → YouTube, `YouTube Playlist Downloads` by default). A folder inside the container is deleted when the container is recreated, taking downloaded media and subtitles with it. Notes on `/notes` are not affected.

### Storage

- **Translation languages and followed playlists are database rows with foreign keys.** Deleting a language now removes every job that names it, finished ones too, as the delete dialog already said, along with its folder batches and its place in folder settings and playlists. Deleting a language whose job is translating right now is refused until that job stops. A YouTube download or scan that finishes after its language was deleted skips that language's job and logs it. Unfollowing a playlist keeps its downloaded videos and notes linked to it.
- **`config.json` keeps its last 10 versions.** Each save copies the version it replaces to `config-backups/` in the config folder, with the same private file mode. A save that changes nothing adds no copy.
- **Corrections keep each original.** The first time a correction rule rewrites a subtitle file, the file as it was is saved once in `corrections-originals/` in the data folder, at its path in the media folder. To undo the corrections, copy it back. If the original cannot be saved, the file is not rewritten.

### Library

- **Rows are files.** Each row is one video or subtitle, with a chip per target language (queued, translating, done or failed) and a transcription chip for videos.
- **One set of counts.** It serves the header, the sidebar, the folders and the status chips. A file counts as Done only when every language is done.
- **Multi-select.** It runs, moves to the front, retries or removes the chosen files' jobs, and acts only on files you can see. The selection clears when the view changes.
- **Restored from the old Library:** a language filter, **Translate** and **Transcribe + Translate** buttons on rows, and the Transcriptions tab.
- **Scoped runs.** Retry or Translate on a file runs only that file's jobs, and **Run next** during a run of chosen jobs runs next.
- **Deleted translations.** A finished translation whose file you deleted shows as needing translation again.
- **YouTube downloads** have their own folder in the sidebar, so the folders add up to All.

### Reliability

- **Every engine waits out an outage.** Transcription work, Convert batches and the YouTube worker now wait for the Whisper backend or an LLM connection the way the translation queue does, instead of failing the item. One wait per dependency asks after 1, 2, 5, and then every 10 minutes, and every engine's work continues once the dependency answers.
- **The cause shows.** The sidebar and the queue band say "Waiting for Whisper backend" or "Waiting for an LLM connection" instead of "Queue idle", with the cause (connection refused, host unreachable, name does not resolve, TLS failure, refused token, proxy error, no answer in time), since when, the next try, and the last error.
- **A proxy's 502, 503 or 504 with nothing of the backend's own in it** counts as the backend being away, not as its answer.
- **A wrong port, an expired certificate or a refused Whisper token** shows its cause, and after 30 minutes of one outage, whatever its causes, SubSmelt logs an error with the latest cause and shows one notice that links to Settings.
- **A busy Whisper backend** (its own 503 saying it runs another transcription) is waited out, and does not count as a loss.
- **Inside a translation job, a proxy's 502, 503 or 504 page from an LLM host** counts as the host being away, so the job keeps its finished chunks and waits instead of failing.
- **A YouTube video whose run loses the backend** (a proxy error, a broken connection, or no answer while the PC sleeps) joins the shared wait without spending an attempt, and shows in the band.
- **Convert batches can be cancelled.** The band says when Convert batches wait and links to the Convert page, whose Cancel batch drops the files not done yet and keeps the finished ones.
- **A Start during a wait** asks at once without lengthening the time to the next ask, and Stop all on transcription leaves the wait.
- **Cloud connections** are asked at their provider's models endpoint, which is not billed.
- **A file or YouTube video that loses the backend or every connection 3 times** while it runs fails with the cause instead of waiting without end.
- **A backend busy with another transcription** keeps the file waiting without counting a loss, and it starts as soon as the backend is free.
- **A file queued again just after its run was cancelled** waits for that run to end instead of failing as already running.
- **A backend that falls over while a file still uploads** (`EPIPE`) makes the file wait for the backend like any lost connection, instead of failing it.
- **A file that waits for a place a YouTube run holds** can be cancelled at once.
- **Whisper runs** are no longer cut off after 5 silent minutes; the run's own timeout applies.
- **Log writes.** A failed log write no longer crashes the server.

### Translation

- Lines the model sends back untranslated, such as English lines in a Chinese translation, are asked again together, once per chunk and in up to 20 chunks per file. The answer replaces a line only when it translates more of it, so a line that keeps a command, product name or term in English on purpose (`npm install react`, "Claude Code", "plugin 和 hook") stays as the model first wrote it. A target named as Latin, romanized or romaji, such as "Serbian (Latin)", "Hindi (Romanized)", "Japanese (romaji)" or `sr-Latn`, expects Latin letters.
- A chunk whose answer cannot be read, has the wrong number of lines, is cut off or does not fit the model's context is sent again in halves before SubSmelt falls back to one line at a time.
- The job details drawer shows how many lines kept their source text and how many came back untranslated.
- A translation no longer saves English source lines as a finished translation when every LLM connection goes down or a server starts refusing every request partway through a file. The job waits for a connection or fails with the error. A job that loses its connection 3 times without saving more of the file fails instead of starting over without end.
- **Untranslated lines are asked again when a job resumes.** A line saved untranslated, for example because its retry met an outage, is asked again on its own budget of 5 rounds per run (`roundsPerResume`), so new chunks keep the file's 20. Asking stops at the first unanswered request, so a resume on a failing server fails as fast as before.
- **Fewer good lines are counted as untranslated.** Lines made mostly of code (`npm install react`, `console.log(x)`), product names written in lowercase (`iPhone`, `macOS`), a lowercase transcript of a product name answered as the product spells it (`Claude Code`), English terms kept in the singular (`plugin 和 hook`), and English lines of a Japanese file translated into English are no longer asked again. A sentence that only mentions a program, a site or a flag still counts when it comes back in English. On the reviewer's 219-line corpus, false positives drop from 27 to 9 with the same recall.
- **A model that never returns the right line count costs fewer requests.** After 2 minimum-size pieces of a file do not fit, the file stops halving and goes line by line. A 400-line file now takes 446 requests instead of 680.
- **Retry gives a job a fresh count of connection losses**, so a job that lost its connections twice waits again on its next loss instead of failing.

### YouTube

- After a change to **Videos already in the playlist** queues old videos, the playlist page says how many are queued and why, with **Undo** and **Dismiss**. Undo puts the previous choice back and skips those videos again. It asks YouTube nothing, so it works while YouTube requests are paused. Videos already downloading keep going. On a manual playlist the banner says the videos are waiting.
- Downloaded media files carry the video's YouTube upload time as their modified date, to the second when YouTube gives it, else noon UTC of the upload day. Files downloaded before are dated once at startup; transcription and downloads wait for that up to 30 seconds, and a slower pass finishes in the background. A file marked as having no speech keeps the mark, and a symlink in the download folder is left alone. Subtitles and notes keep their own dates.
- **Posted since** no longer queues old videos when YouTube sends an incomplete first listing. The first check now fails with the counts in its error and tries again at the next check. Later checks accept a listing YouTube cannot fully reload, as before. A followed channel whose live streams also appear among its videos finishes its first check.
- **Posted since** no longer guesses when a video near the cutoff cannot have its exact upload date looked up (a timeout, an outdated yt-dlp, a members-only or age-restricted video). The video waits under Skipped as **Upload date not confirmed**, the playlist page counts these videos, and each check looks up to 20 of them again and applies the filter to the dates it finds. You can still pick one by hand. Videos within a day of the cutoff, and videos YouTube shows as a month old in March, now always get the exact lookup.
- Editing a playlist asks to confirm a large download only for a change that can start one, counts the videos that change can bring in, including undated ones and ones dated just before the cutoff, and asks again when the choice changes. The month picker shows each month's videos while editing, and an unrelated edit keeps a cutoff saved for the middle of a month.
- A second change to the filter while one is still being applied is refused with a message, instead of leaving the videos and the saved choice disagreeing.
- **Undo** after a change to **Videos already in the playlist** now puts back every video the change moved: the ones it queued are skipped again, the ones it skipped are queued again, and the ones it left waiting for their upload date return to where they were, also when a later check queued them under the new choice. Shorts and live streams turned on after the change go back to where the earlier choice has them. A video downloaded, picked or skipped by hand since the change stays where it is. A change that queues nothing offers no Undo and clears the last one. An Undo whose videos have all started downloading no longer comes back when a later check queues more, and can no longer be used through the API either.
- **Undo** after a change to **Videos already in the playlist** is offered for 7 days. After that it is gone, so a later upload-date check that queues one more video can no longer bring it back weeks on, and the API refuses it.
- A change to **Videos already in the playlist** asks YouTube for at most 20 upload dates, and only for videos whose next date check is due. The other videos it cannot decide, queued ones included, wait under Skipped for the hourly checks, which queue them again only if the new choice keeps them. So a change no longer holds the playlist for hours, and a narrower choice leaves no older video queued.
- Turning Shorts or live streams on for a channel asks for upload dates the same way: at most 20, only those due, and the rest wait for the hourly checks.
- Unfollowing a playlist forgets when its videos' upload dates are due to be checked again, so following it again checks them at once. A date check still running at the unfollow leaves nothing behind.
- When dating downloaded files at startup takes more than 30 seconds, work starts once the file being dated is done, or 5 seconds later if it is still not done, and the files not yet dated wait for the next start. Before, dating them while work ran could fail a transcription upload or a subtitle intake that was reading the file. A file whose dating finishes after those 5 seconds can still fail one upload, which is retried, and the log names the file. Missing files and files with no known upload time are looked at again only after a day, and the newest downloads are dated first, so they no longer use up the 30 seconds at every start.

### Settings

- **Every change saves on its own,** and the header shows **Saving…**, **Saved**, or **Couldn't save** with **Retry** and the reason.
- **Addresses, folders, tokens and numbers** save when you press Enter or leave the field.
- **A refused change** stays marked and doesn't hold back the others.
- **Changing a connection's address, or the Whisper backend's,** to another server waits for its key or token, and then saves both together.
- **Leaving with an unsaved change** says so, and closing the page asks first.
- **Removing a connection** asks first and names the saved key it deletes.
- **Reset** restores the server's default prompt and asks first.
- **Correction lists** save a rule once both its fields are filled. Retranslating after a correction runs only the translations that correction queued.
- **A stale tab no longer undoes a list changed elsewhere.** Connections, correction lists and scan profiles are each saved as one list. A save from a tab or device that loaded an older list used to replace the whole list, so a connection and its key added elsewhere, or a rule deleted elsewhere, were lost or brought back. Each list now has a revision. A save based on an old one is refused, the edit is merged by item and field into the current list, and the merged list is saved. This covers Settings, the Library's folder corrections and the **Fix a word** dialog.
- **A real conflict waits for you.** When the same item was changed both ways, or an edited item was deleted elsewhere, Settings says "Changed in another tab or by another device; reloaded", keeps your edit on screen, and offers **Save mine** or **Discard mine**. A typed API key stays in the edit.
- **A key goes only to the server it was typed for.** A key typed in a stale tab is no longer dropped when the list changed elsewhere, and is never saved with an address, or provider, changed elsewhere: that edit waits for **Save mine** or **Discard mine**. The same holds when a key was saved elsewhere for the same connection, when both tabs reordered a list, and when one tab set a correction rule to every language while the other changed its languages.
- **A page opened before this update** still saves its other settings. Its change to a list is not saved, and it says to reload the page.
- **A language edited to translate into another one no longer writes under the old one's file names.** Editing a language under Languages to translate into another one (Japanese to French, or giving a restored task its language) left its jobs pointing at the old names, so a retry wrote French into `Show.jpn.srt` and a re-translate replaced a real Japanese `Show.jpn.srt` with French. Now its waiting and failed jobs move to the new names (`Show.fra.srt`), and its finished jobs are removed: their files stay on disk as they are, and the Library shows the new language as not translated yet. The log counts both. While one of its jobs is translating, the edit is refused until that job stops. An edit that keeps the language, such as its prompt, leaves the jobs as they were. Saving such an edit asks first, and says the next scan translates the library into the new language again. A pattern that writes into a subfolder, such as `subs/{{name}}.{{lang_code}}.srt`, keeps its jobs in that subfolder.
- **The Edit Translation dialog scrolls** on a window too short to show it whole, so its Save button can always be reached.

### Whisper backend

- **Spelling hints are accepted and ignored.** A transcription request can carry `hotwords`, such as the names a folder's corrections fix, but the backend does not apply them, and `supports.hotwords` is false for every model. Every way of applying them lost speech on fast English: faster-whisper's hotword option dropped a 30-second window, and the same terms in a 60-token initial prompt lost a window in 5 of 16 runs, against 2 of 12 without hints. The initial prompt still reaches the engine as sent, with no new length limit. A control character in the prompt other than tab or a line break, such as NUL, becomes a space, and a lone surrogate is dropped, instead of failing the job.
- **An upload no longer fails when free disk space cannot be read.** It was refused with `insufficient_disk` instead of going ahead, as it does when free RAM cannot be read.

### Security

- **Saved keys stay with their server.** A saved API key or Whisper token is only ever sent to the server it was saved for. Changing a connection's address or provider asks for the key again.
- **DNS rebinding** is closed by default (see Hosts above).

### Screens

- **Honest loading and errors.** Transcribe, Settings and Logs show loading as loading and failures as failures, with **Retry**. Settings no longer shows a form before its values load, which could wipe saved connections.
- **No idle polling.** An idle Library no longer polls the server every 1.5 seconds.

### Phones and narrow screens

- Every page was checked at 375, 768 and 1280 px, and again in German and Russian on a phone. Nothing scrolls sideways or overlaps any more, the first list row shows on the first screen, and every button, link, switch and checkbox on a phone is at least 44 px tall, including the Logs level filters and **Follow**, and **Format only** and **Translate** on Convert.
- A playlist's page shows its whole title, its download folder on a line of its own, and **Upload dates not confirmed** as a warning beside the counts, at every width. The playlist page and the playlist list name the download folder from the media folder, as the Library does (`YouTube/…`), not by its full path. On a phone the playlist's header is tighter, so the first video shows on the first screen in English, German and Russian. Video titles, channels and failure reasons are no longer cut at two lines. The **Notes →** link on the playlist card is gone; the **Notes** tab above opens the same playlist's notes. The row of status tabs fades at each end that has more tabs past it, at any width.
- On a phone, Transcribe folds its run options under a **Run options** heading that names the current model, language and format. Opened, it says the options apply to every transcription started from the page. Languages are shown by name, with **Auto-detect** for automatic detection.
- Warning text in the light theme, such as **Upload dates not confirmed**, is darker and reaches 4.5:1 contrast on its tinted background.
- Logs opens with **Overview** closed and remembers whether you opened it. A Russian warning in its problem list no longer runs over the message.
- The Languages switches are named after their language for screen readers, for example "Enabled for Chinese (Traditional)". A long target language wraps instead of running under the card's buttons.
- Usage tables fit their card at every width, with long file names cut short on one line, and the time labels under the Logs and Usage charts are evenly spaced.

### Removed

- **Read image subtitles** (PGS and VobSub OCR through Subtitle Edit) and `SUBSMELT_SECONV_PATH` are gone. Text subtitle tracks still import from the video panel and during scans.
- **Identify speakers** and the background-music flag are gone from the Transcribe page and from requests to the Whisper backend. A saved `speaker_diarization` or `bgm_separation` in the advanced STT options is ignored.
- **Transcribe from URL** is gone from the Transcribe page, the work API and `scripts/subsmelt.mjs` (`--url`). YouTube playlists still download each video and upload it for transcription. Saved URL work is dropped at startup.
- Built-in HTTP Basic authentication (`SUBSMELT_BASIC_USER` and `SUBSMELT_BASIC_PASSWORD`) is gone. Put an authenticating reverse proxy in front of SubSmelt instead. The Host check (`SUBSMELT_ALLOWED_HOSTS`) and the cross-site guard stay.
- Settings are no longer set from the environment. `LLM_ENDPOINT`, `API_KEY`, `MODEL`, `WHISPER_BACKEND_URL`, `WHISPER_BACKEND_TOKEN`, `WHISPER_TRANSPORT`, `WHISPER_AUDIO_ONLY_UPLOAD` and the `API_KEY_FILE` and `WHISPER_BACKEND_TOKEN_FILE` mounted secrets are ignored, and Settings no longer shows fields as set by the environment. Enter these values in Settings; `config.json` is the only source.
- `docker-compose.whisper.yml` and `docker-compose.whisper.gpu.yml`, which ran the Linux Whisper backend beside SubSmelt, are gone. Run the Windows or Mac backend and set its address in Settings.
- SubSmelt always uploads media to the Whisper backend. The shared-folder transport, its **File transport** choice and the **Path mapping** fields are gone, as are `transcription_transport`, `transcription_path_map_from` and `transcription_path_map_to`. A backend on the same machine now receives uploads too. The **When RAM is low** choices other than **Run anyway** never applied to uploads and still do not.
- The single-connection LLM settings from before connections (`llm_endpoint`, `api_key`, `model`, `api_type`, `cloud_provider`, `cloud_api_key_*` and `cloud_model_*`) and the unused `dashboard_sort_by` and `dashboard_sort_dir` are gone. Saved connections are unchanged. A fresh install starts with one local connection that has no model, so the setup checklist waits until you choose one. `config.json` drops settings this version does not have the next time it is saved.
- **Webhooks** (`notify_*`) are gone.
- **Processing profiles and the source review pause** are gone. Work that was waiting for review loads but can no longer be approved.
- **Per-folder transcription defaults** and the raw config drawer are gone.
- **The YouTube Data API key and the Added since backfill** are gone. A playlist that used Added since loads as Posted since the same date.
- **Watcher file events** and the `chokidar` dependency are gone, and scheduled scans stay. A config that watched with file events only gets no watcher until you set a polling interval.
- **Show subtitle warnings** goes with the quality report in the Library preview (issue list, **Show only issues**, **Jump to next issue**, highlighted rows) and the Convert page's quality check. **Merge short segments** goes with the merge pass in the Whisper backend, which now ignores the option.
- **The Whisper backend** drops what SubSmelt 1.0 no longer calls: speaker diarization, URL downloads (`/transcribe/url/stream`), and the shared-folder routes `/transcribe`, `/transcribe/stream` and `/preflight`, with the media root setting (`SUBSMELT_WHISPER_MEDIA_ROOT`, `--media-root` on the Mac installer). Older SubSmelt versions that use those routes need the previous backend.

### Under the hood

- **Translator.** The translation engine is split into small modules.
- **Engine code out of routes.** Transcription, Convert, model listing and the benchmark runner moved out of `routes/` into their own modules.
- **The library scanner** is split into `src/server/scanner/`.
- **The run marker** is removed.
- **These moves change no behavior.** Each was checked with a byte-identical trace of the code before and after it.
- **`docs/CURRENT-STATE.md`** describes how SubSmelt is built and runs, and `docs/TODO.md` lists what comes after 1.0.

Versions before 1.0.0 are no longer published. 1.0.0 lists everything that changed since 0.9.17.
