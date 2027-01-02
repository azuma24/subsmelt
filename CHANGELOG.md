# Changelog

All notable changes to SubSmelt. The app ships as `v<version>`. When the
Whisper backend changes, its Windows installer and macOS app ship together
under `whisper-v<version>` with the same version number.

## [Unreleased]

### Subtitles inside videos

- SubSmelt now uses the text subtitles inside MKV, MP4 and MOV files before it translates or transcribes. A subtitle already in your language is saved beside the video without using the LLM or speech-to-text. Any other text subtitle can be translated in place of running speech-to-text. The video is never changed.
- In a video's panel, see every track with its language, type and format. Preview one, extract it, extract and translate it in one step, or extract several at once. Forced, signs and commentary tracks are never picked automatically.
- Extract from a folder, a selection or the whole library with **Extract subtitles…**. Check what it would save before you start. Progress, cancel and retry are in the Library, and a restart continues where it stopped.
- New in **Settings → Sources & Monitoring**: **Subtitles inside videos**. Turn the feature off, extract the languages you list during every scan, or save an SRT copy of styled subtitles.
- Image-based subtitles (PGS, VobSub) are shown but not read. They need OCR, which SubSmelt doesn't have.
- Chinese tracks tagged only `chi` are told apart by their text. If the text leaves it open, the track stays "Chinese (script unknown)" and never counts as Traditional or Simplified.
- Extraction works on network shares without hard links and never replaces a file.

### Changed

- A scan no longer translates into a language the video already has, beside it or inside it. If a video has several tracks in one language, the complete one is used. Before, that video waited for review.
- The Docker image can now read MP4 timed text, ASS and plain text tracks.

## [1.1.2] — 2026-12-31

Live transcript lines, the thread and beam limits, the speech API and the new control window need Whisper backend 1.1.2. SubSmelt 1.1.2 also works with backend 1.1.0, without those features.

### Desktop control window

- The light control window now has an overview with memory meters and server controls, a three-step connection guide, and a log monitor with severity filters and an option to follow new entries. Use Compact view to keep the controls beside another app.
- Copy the server URL and token separately. While the server runs, Overview keeps its connection details separate from unapplied edits in Setup. Generating a replacement token now asks for confirmation.

### Speech to text

- Use [Lemonade](https://lemonade-server.ai) for transcription, for example on an AMD Strix Halo machine. In **Settings → Speech-to-text**, open the **Lemonade** tab, enter the server URL and pick a Whisper size. Whisper Large v3 is the default. Models the server doesn't have yet can be downloaded from the same tab, with progress.
- **Compare the services** in the Speech-to-text settings shows what Subsmelt's own backend, Scribecrate and Lemonade each support.
- Watch the latest timestamped line in **Transcribe** and **Library** while the SubSmelt backend processes a file. Reloading restores the current line. Only the finished transcript becomes a subtitle.
- Set a CPU thread count and a maximum beam size on the speech server. Settings shows both limits. The default beam limit is 10.
- Connect OpenAI-compatible clients to the local [speech API](backend-whisper/README.md#openai-compatible-speech-api) for transcription, streaming text and speech translation into English.
- Recognition checkpoints now include Whisper decoder measurements. Older checkpoints are skipped, so the first repeat of an earlier job may need to recognize the audio again.

## [1.1.1] — 2026-12-30

### Speech to text

- Use [ScribeCrate](https://github.com/hwdsl2/scribecrate) on its own for transcription, including YouTube videos without usable creator captions. SubSmelt still handles translation and corrections.
- In **Settings → Speech-to-text**, save and test both connections. Each tab keeps its own server URL and token. Choose **Use Subsmelt** or **Use Scribecrate** to switch. Opening a tab leaves the active service unchanged.
- Adjust beam size, temperature, the initial prompt and word timestamps for ScribeCrate. Choose the model and device on the ScribeCrate server.
- Queued jobs and retries use the active service. A running transcription keeps its original connection. If a server rejects a token, saving the corrected token lets waiting work resume.
- Fixed a crash on Node 26.0.0 when you cancel a transcription or the speech service rejects a file before the upload finishes.
- Existing SubSmelt installations can keep using [Whisper backend 1.1.0](https://github.com/azuma24/subsmelt/releases/tag/whisper-v1.1.0).

## [1.1.0] — 2026-12-25

### Before you update

- Scheduled scans and the watcher no longer retry a transcription that failed or was cancelled. After you fix the cause, such as a wrong backend token, press **Scan** to try those videos again.
- Whisper backend 1.1.0 does not start when its settings file is damaged. It names the file and leaves it unchanged. Correct the file, or delete it to start with new settings.

### Translation

- Translated lines that start with words such as "Wait", or with `>>` or `#`, are kept whole. SubSmelt used to mistake some of them for the model's notes and drop or cut them.
- A subtitle that appears while its translation is running is kept, and the job shows as failed. To use the translation instead, remove that file and press **Retry**. Finished lines are not translated again.
- After a transcription, SubSmelt translates only the new transcript, not another subtitle of the same video.
- Fonts and graphics embedded in ASS and SSA files stay intact.
- In Preview, text you type while a save is running is kept.

### Corrections

- A regular expression that takes more than five seconds on one file is stopped and named in the log. Your other rules still apply. Before, such a rule could freeze the server.
- Pressing Escape in a rule undoes only that rule. Closing the Library's corrections drawer with unsaved rules asks first.

### YouTube

- With a shared GPU, translation waits only for videos that will be downloaded. Videos from unfollowed playlists no longer hold it back.
- Copying a finished download to another disk no longer freezes the server.
- Notes for a channel you unfollowed stay in that channel's folder.

### Settings

- **Remove folder settings** asks first and says what will change.
- The Whisper token field no longer holds placeholder text that could be saved as your token. Use **Remove token** to clear a saved token.

### Whisper

- [Whisper backend 1.1.0](https://github.com/azuma24/subsmelt/releases/tag/whisper-v1.1.0) frees its slot when an upload sends nothing for two minutes. Before, a cut-off upload could keep it busy until a restart.
- Update the backend separately to get these changes. The speech recognition models are unchanged.

## [1.0.9] — 2026-12-24

### Subtitle processing

- Library scans match existing translations faster, especially when a folder has many target languages. Custom file names and older language codes still work.
- Large correction lists skip rules that cannot match. Rules still run in order, including when one replacement creates a match for the next rule.
- Quality checks reuse line measurements and timing information. SubSmelt also speeds up line wrapping and common SRT and WebVTT conversions while preserving empty cues and formatting.
- The Docker image includes the Rust engine. Source installations can still run without it.

### Whisper

- [Whisper backend 1.0.9](https://github.com/azuma24/subsmelt/releases/tag/whisper-v1.0.9) aligns words and splits long subtitles faster when word timestamps are available. Reported render time now includes this work.
- Update the backend separately to get these changes. The speech recognition models are unchanged.

## [1.0.8] — 2026-12-24

This app release uses the existing [Whisper backend 1.0.0](https://github.com/azuma24/subsmelt/releases/tag/whisper-v1.0.0).

### Corrections

- Move correction lists between installations from **Settings → Corrections**. **Export JSON** saves `subsmelt-corrections.json` with rule order, folder assignments, language filters, exceptions and enabled states. Connection settings and API keys stay on the original installation.
- **Import JSON** shows which folders each list will apply to before you confirm. It adds new lists, skips identical lists and stops if rules conflict. Existing lists stay intact.

## [1.0.7] — 2026-12-19

This app release uses the existing [Whisper backend 1.0.0](https://github.com/azuma24/subsmelt/releases/tag/whisper-v1.0.0).

### YouTube

- New playlist and channel follows save the creator’s subtitles beside the download, such as `Video.jpn.srt` for `Video.mp4`. SubSmelt translates from that file and detects the source language for each video.
- Choose one or more languages under **Translate to**. Use **Other language…** to enter a name and code. Adding a language here leaves it off for library scans.
- SubSmelt skips automatic YouTube captions and retries failed caption downloads. Whisper runs only when no usable creator subtitles are available.
- Existing follows keep their saved settings. Choose **Translate from creator subtitles** in **Folder settings** to switch. Use **Run again** on a finished video to add missing translations from its saved source.

## [1.0.6] — 2026-12-17

This app release uses the existing [Whisper backend 1.0.0](https://github.com/azuma24/subsmelt/releases/tag/whisper-v1.0.0).

### Library

- **Preview a translation while it runs.** Select the eye on a file's row or choose **Preview** in the file panel. The header shows the translated title as soon as it's saved. A thin progress bar, line count and percentage track the subtitles through analysis, translation, review and finalization. An estimate appears after at least 10 seconds of translation and three new lines.

- **See which lines just arrived.** New translations briefly highlight as they appear. Select **Translated only** to hide pending lines, even when chunks finish out of order. On phones, tap the magnifying glass to search. You can search and copy while you wait. Editing, downloads and **Show only changed** become available when translation finishes. Re-translating keeps the previous file on disk but hides its lines in Preview.

- **Titles are translated automatically.** SubSmelt requests the title when translation starts and saves it in the output folder's `.subsmelt_titles.json`. If the folder doesn't exist yet, the title waits until the subtitles are ready. If the first request fails, SubSmelt retries once on the connection that finished the subtitles. The **Translated Title Sidecar** switch has been removed.

- Library scans keep translated titles when you use custom output folders or filenames. **Stop** also cancels title repairs for skipped jobs.

### Upgrading from 1.0.4 or earlier

[Back up the application state](docs/backup-restore.md) and your media
before starting the new container. SubSmelt renames older YouTube downloads
such as `Episode [video ID].mp4` to `Episode.mp4` and updates the related
subtitles, translations, and database records. Duplicate titles get a number,
such as `Episode (2).mp4`.

The first start can take longer on large libraries. If a transcription is
queued or running, or a playlist folder move is incomplete, SubSmelt waits
until a later startup to rename those downloads.
