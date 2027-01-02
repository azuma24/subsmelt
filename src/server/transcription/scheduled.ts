import { embeddedVideoIdentity, VIDEO_SETTLE_MS } from "../embedded-subtitles.js";
import { assertSubtitleIntakeStillMissing } from "../subtitle-intake.js";
import { noSpeechVideos } from "../transcription-history.js";
import type { NoSubtitleBehavior } from "../../shared/folder-settings.js";
import type { ScannedFile } from "../scanner.js";
import type { TranscribePostAction } from "../transcription-client.js";
import { transcriptionWork, type WorkInput, type WorkRunner } from "./work.js";

interface MissingTranscriptOptions {
  silent?: (path: string) => boolean;
  requireSettled?: boolean;
  signal?: AbortSignal;
}

export function unclaimedTranscripts(inputs: WorkInput[], runner: WorkRunner = transcriptionWork): WorkInput[] {
  const claimed = new Set(
    runner.store
      .list()
      .filter((item) => item.kind === "file" && ["queued", "running"].includes(item.status))
      .map((item) => item.input),
  );
  return inputs.filter(({ input }) => !claimed.has(input));
}

export function enqueueTranscripts(inputs: WorkInput[], runner: WorkRunner = transcriptionWork): void {
  // A scan that finds only work already queued starts nothing, so it never asks a backend the work waits for.
  const fresh = unclaimedTranscripts(inputs, runner);
  if (fresh.length === 0) return;
  runner.store.enqueue(fresh);
  runner.start();
}

export async function missingTranscripts(
  files: ScannedFile[],
  behaviorFor: (video: string) => NoSubtitleBehavior,
  { silent = (path) => noSpeechVideos.has(path), requireSettled = true, signal }: MissingTranscriptOptions = {},
): Promise<WorkInput[]> {
  const postActions = new Map<string, TranscribePostAction>();
  for (const { videoPath, subtitles, intake, tracks } of files) {
    if (!videoPath || intake || tracks || subtitles.length > 0 || silent(videoPath)) continue;
    const behavior = behaviorFor(videoPath);
    if (behavior !== "ask") postActions.set(videoPath, behavior === "transcribe" ? "transcribe_only" : behavior);
  }
  const missing = [...postActions.keys()];
  const candidates = [];
  if (requireSettled) {
    const concurrency = 16;
    for (let start = 0; start < missing.length; start += concurrency) {
      signal?.throwIfAborted();
      const batch = await Promise.all(
        missing.slice(start, start + concurrency).map(async (input) => {
          const identity = await embeddedVideoIdentity(input).catch(() => null);
          return identity && Date.now() - identity.changedAt >= VIDEO_SETTLE_MS
            ? { input, videoRevision: identity.revision }
            : null;
        }),
      );
      for (const candidate of batch) if (candidate) candidates.push(candidate);
    }
  } else {
    for (const input of missing) candidates.push({ input, videoRevision: undefined });
  }

  signal?.throwIfAborted();
  return candidates.map(({ input, videoRevision }) => ({
    kind: "file",
    input,
    request: { postAction: postActions.get(input), ...(videoRevision && { videoRevision }) },
  }));
}

export async function intakeTranscripts(files: ScannedFile[], signal?: AbortSignal): Promise<WorkInput[]> {
  const inputs: WorkInput[] = [];
  for (const { videoPath, intake } of files) {
    signal?.throwIfAborted();
    if (
      !videoPath ||
      !intake?.revision ||
      (intake.action !== "transcribe" && intake.action !== "transcribe_and_translate") ||
      noSpeechVideos.has(videoPath)
    )
      continue;
    try {
      await assertSubtitleIntakeStillMissing(videoPath, intake.revision);
    } catch {
      continue; // A concurrent write changed the video or added a subtitle. A later scan reevaluates it.
    }
    inputs.push({
      kind: "file",
      input: videoPath,
      request: {
        language: intake.language,
        postAction: intake.action === "transcribe" ? "transcribe_only" : "transcribe_and_translate",
        subtitleIntakeRevision: intake.revision,
      },
    });
  }
  signal?.throwIfAborted();
  return inputs;
}
