# Library subtitle intake

Open **Folder settings** for the folder you want to manage, from the Library folder header or its card in **Settings → Sources & Monitoring**. Under **Source subtitle**, choose the **Translate from** language and what to do if there's no usable subtitle at all. A subfolder inherits each choice it does not set, and **Any subtitle** turns the rule off for a subfolder. A Scan Preview shows the source decision for each opted-in video. Manual scans and scheduled scans follow the same selection. Use Pause monitoring to stop scheduled scans. Manual scans and queued work are still available.

A readable, timed sidecar whose filename identifies the source language takes priority. When the scan finds one unambiguous embedded text track in that language, it can import the track beside the video. Confirmed caption absence can trigger speech recognition if the rule permits it and a transcription backend is configured. Forced tracks, ambiguous languages, unsupported formats, image tracks and failed probes stay available for review.

Unattended speech recognition checks for newly arrived captions again before publication. SubSmelt uploads the video, verifies it did not change, and publishes the returned transcript as the sidecar itself.
