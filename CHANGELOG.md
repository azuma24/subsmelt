# Changelog

All notable changes to SubSmelt. The app ships as `v<version>`. When the
Whisper backend changes, its Windows installer and macOS app ship together
under `whisper-v<version>` with the same version number.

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

## [0.9.17] — 2026-12-07

### YouTube

- A translation that fails, for example while the LLM connection is down, now fails its video with the error. Before, the video went done and its note had no translation. **Retry** translates it again and rewrites the note. On the row, only the translation that failed says "not translated".
- Done videos have **Run again**. It reuses the media and transcript on disk, writes any translation the video is missing and rewrites its note. Use it on notes saved without a translation during an earlier LLM outage. Run again and Retry keep a video's file where it is even after the playlist's folder changes, instead of downloading it again.
- When the Whisper backend cannot be reached, videos wait and try again every 2 minutes. Before, they failed for good after about 7 hours. The YouTube page says the backend cannot be reached instead of asking you to set it up. A backend that is asleep and never answers, or stops halfway through its health answer, counts as unreachable too, and waiting videos no longer hold Library translations back when the GPU is shared.
- A video with no speech fails after one Whisper run instead of four runs over about 7 hours.
- A video whose subtitle file was deleted no longer stays at Translating forever. It moves to Needs attention, where Retry makes the subtitles again and rewrites the note.
- Deleting a translation task takes it off the playlists that listed it. Playlists that still list a deleted task drop it at startup.
- Failed subtitle steps and notes that cannot be written appear in Logs, so you can see why a video stopped.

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
