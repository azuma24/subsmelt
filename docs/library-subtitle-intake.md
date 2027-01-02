# Library subtitle intake

Open **Folder settings** for the folder you want to manage, from the Library folder header or its card in **Settings → Sources & Monitoring**. Under **Source subtitle**, choose the **Translate from** language and what to do if there's no usable subtitle at all. A subfolder inherits each choice it does not set, and **Any subtitle** turns the rule off for a subfolder. A Scan Preview shows the source decision for each opted-in video. Manual scans and scheduled scans follow the same selection. Use Pause monitoring to stop scheduled scans. Manual scans and queued work are still available.

A readable, timed sidecar whose filename identifies the source language takes priority. When the video holds a complete text track in that language, the scan can import it beside the video. With several, it takes the plainest complete one. Confirmed caption absence can trigger speech recognition if the rule permits it and a transcription backend is configured. Forced tracks, ambiguous languages, unsupported formats, image tracks and failed probes stay available for review.

Unattended speech recognition checks for newly arrived captions again before publication. SubSmelt uploads the video, verifies it did not change, and publishes the returned transcript as the sidecar itself.

## Subtitles inside videos

For every video it would otherwise translate or transcribe, a scan looks for the first of these that exists:

1. A subtitle in your language beside the video. Nothing to do.
2. A text track in your language inside the video. SubSmelt saves it beside the video. It uses no LLM and no speech-to-text.
3. Another subtitle beside the video. SubSmelt translates it.
4. Another text track inside the video. SubSmelt saves it, then translates it.
5. Speech-to-text, if you set it up and the folder's rules allow it.

SubSmelt only reads the video. The subtitle goes beside it as `Serenity.eng.srt`, in the track's own format, and a file that exists is never replaced. SubSmelt needs write access to the folder. A folder it cannot write to is left out of scans, and the video's panel says why.

### Which tracks are used

SubSmelt picks complete dialogue tracks. Among several in one language it prefers a plain track to one for the deaf and hard of hearing (SDH), then the default track, then the longest. Forced, signs and songs, and commentary tracks are never picked on their own. You can still extract them from the video's panel.

The language comes from the track's tag and title, and if those leave it open, from a sample of its text. Chinese tagged only `chi` or `zho` counts as Traditional or Simplified when its text shows which. If the text is not clear enough, the panel shows **Chinese (script unknown)**, and the track is neither taken as your language nor translated from on its own.

Image-based tracks (PGS, VobSub, DVB) are listed as "Image-based subtitle — OCR required, extraction skipped." They don't start speech-to-text by themselves.

### Extract by hand

- **One video:** open its panel in the Library. Under **Subtitles inside the video**, preview a track, extract it, or extract and translate it. **Rescan** reads the file again.
- **A folder, a selection or the library:** choose **Extract subtitles…**. At **All files** it is in the **…** menu. Choose what's needed for your languages, the languages you list in Settings, or every text track. The dialog first shows how many files it would save, with examples. Nothing is written until you confirm.

Two videos are extracted at a time. Cancel keeps the files already saved. A track that fails is tried once more, then left alone until the video changes or you ask again.

### Settings

**Settings → Sources & Monitoring → Subtitles inside videos**

| Setting | Default | What it does |
|---|---|---|
| **Use subtitles inside videos** | On | The order above. When off, scans look only inside videos of folders with a **Translate from** language. |
| **Extract during every scan** | Off | Also saves the listed languages from every video. The first such scan reads every video once, which can take long on a network share. Later scans read only new and changed ones. |
| **Languages to extract** | Empty | Codes in your order of preference, such as `eng, jpn, zh-Hant`. The order also decides which track is translated from. |
| **Save an SRT copy too** | Off | Writes an SRT beside a styled ASS or SSA subtitle, for players that can't show those. |

If FFmpeg is not on the `PATH`, set `SUBSMELT_FFMPEG` and `SUBSMELT_FFPROBE` to the programs. The Docker image has both.
