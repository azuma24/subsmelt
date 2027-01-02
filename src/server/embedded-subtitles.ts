import { execFile } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { EmbeddedSubtitleProbe, EmbeddedSubtitleTrack } from "../shared/embedded-subtitles.js";
import { SUBTITLE_LANGUAGE_TAG } from "../shared/subtitle-intake.js";
import { forgetCleanup } from "./cleanup-records.js";
import { preferredChinese } from "./config.js";
import { namedLanguage, trackKind } from "./embedded/identify.js";
import { standardLangCode } from "./language-codes.js";
import { findAnyCase, stripLangSuffix } from "./output-names.js";
import { claimFileName, shareFile } from "./shared-files.js";

export const runTool = promisify(execFile);
export const CONTAINER_INPUT = [
  "-protocol_whitelist",
  "file",
  "-format_whitelist",
  "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2",
];
const FORMATS = new Map<string, NonNullable<EmbeddedSubtitleTrack["format"]>>([
  ["subrip", "srt"],
  ["text", "srt"],
  ["mov_text", "srt"],
  ["ass", "ass"],
  ["ssa", "ssa"],
  ["webvtt", "vtt"],
]);
const BITMAP_CODECS = new Set(["dvd_subtitle", "dvb_subtitle", "hdmv_pgs_subtitle", "xsub"]);

export class EmbeddedSubtitleError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export const ffmpegBinary = (): string => process.env.SUBSMELT_FFMPEG || "ffmpeg";
export const ffprobeBinary = (): string => process.env.SUBSMELT_FFPROBE || "ffprobe";

/** The error for a tool that is not installed, or null when the tool ran and failed. */
export function missingTool(error: unknown, tool: "FFmpeg" | "FFprobe"): EmbeddedSubtitleError | null {
  const { code } = error as NodeJS.ErrnoException;
  if (code !== "ENOENT" && code !== "EACCES") return null;
  return new EmbeddedSubtitleError(
    503,
    `${tool} is unavailable on the server. Install FFmpeg, or set SUBSMELT_${tool.toUpperCase()} to its full path.`,
  );
}

export const VIDEO_SETTLE_MS = 2_000;

export async function embeddedVideoIdentity(
  file: string,
): Promise<{ revision: string; stamp: string; changedAt: number }> {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) throw new EmbeddedSubtitleError(404, "The video file could not be opened.");
  // The stamp leaves out the device and inode, which a share can renumber each time it is mounted.
  const stamp = `${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  return {
    revision: `${info.dev}:${info.ino}:${stamp}`,
    stamp,
    changedAt: Math.max(info.mtimeMs, info.ctimeMs),
  };
}

/** The part of a revision that stays the same when a share is mounted again. */
export const revisionStamp = (revision: string): string => revision.split(":").slice(2).join(":");

interface ProbeStream {
  index: number;
  codec_name?: string;
  disposition?: Record<string, number | undefined>;
  tags?: Record<string, string | undefined>;
}

/** MKVToolNix writes each track's cue count as NUMBER_OF_FRAMES, which FFprobe may suffix with a tag language. */
function cueCount(tags: ProbeStream["tags"]): number | null {
  const entry = Object.entries(tags ?? {}).find(([key]) => /^NUMBER_OF_FRAMES(?:-.+)?$/i.test(key));
  const count = Number(entry?.[1]);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

function probeTrack(stream: ProbeStream, durationSeconds: number | null): EmbeddedSubtitleTrack {
  const codec = stream.codec_name ?? "unknown";
  const tag = stream.tags?.language?.trim().toLowerCase();
  const language = tag && tag !== "und" && SUBTITLE_LANGUAGE_TAG.test(tag) ? tag : null;
  const title = (stream.tags?.title?.trim() || stream.tags?.handler_name?.trim())?.slice(0, 200) || null;
  const flag = (name: string) => stream.disposition?.[name] === 1;
  const cues = cueCount(stream.tags);
  const isHearingImpaired = flag("hearing_impaired") || flag("captions");
  return {
    index: stream.index,
    codec,
    language,
    resolvedLanguage: namedLanguage(language, title),
    title,
    isDefault: flag("default"),
    isForced: flag("forced"),
    isHearingImpaired,
    isBitmap: BITMAP_CODECS.has(codec),
    cues,
    format: FORMATS.get(codec) ?? null,
    kind: trackKind({
      title,
      forced: flag("forced"),
      hearingImpaired: isHearingImpaired,
      commentary: flag("comment"),
      lyrics: flag("lyrics") || flag("karaoke"),
      cues,
      durationSeconds,
    }),
  };
}

/**
 * Reads a video's subtitle tracks with FFprobe. `clean` is false when FFprobe
 * listed tracks but complained on the way: a person may still pick one, while
 * nothing unattended relies on the list. Callers want probeTracks, which keeps
 * what this finds.
 */
export async function probeVideo(
  file: string,
  { signal }: { signal?: AbortSignal } = {},
): Promise<EmbeddedSubtitleProbe & { clean: boolean }> {
  const { revision } = await embeddedVideoIdentity(file);
  try {
    const { stdout, stderr } = await runTool(
      ffprobeBinary(),
      [
        "-v",
        "error",
        ...CONTAINER_INPUT,
        "-select_streams",
        "s",
        "-show_entries",
        "stream=index,codec_name:stream_tags:stream_disposition:format=duration",
        "-of",
        "json",
        file,
      ],
      { timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, signal },
    );
    const { streams, format } = JSON.parse(stdout) as { streams?: ProbeStream[]; format?: { duration?: string } };
    if (!Array.isArray(streams) || streams.some((stream) => !Number.isSafeInteger(stream.index))) {
      throw new Error("Incomplete FFprobe result");
    }
    if ((await embeddedVideoIdentity(file)).revision !== revision) {
      throw new EmbeddedSubtitleError(412, "The video changed.");
    }
    const duration = Number(format?.duration);
    return {
      revision,
      tracks: streams.map((stream) => probeTrack(stream, duration > 0 ? duration : null)),
      clean: stderr.trim() === "",
    };
  } catch (error) {
    if (error instanceof EmbeddedSubtitleError || signal?.aborted) throw error;
    throw (
      missingTool(error, "FFprobe") ??
      new EmbeddedSubtitleError(422, "The video’s subtitle tracks could not be read. The file may be damaged.")
    );
  }
}

const KIND_FLAG: Record<EmbeddedSubtitleTrack["kind"], string | null> = {
  full: null,
  sdh: "sdh",
  forced: "forced",
  signs: "forced",
  commentary: "commentary",
};

/** The file a track is saved as, beside its video: `Movie.eng.srt`, `Movie.eng.forced.srt`. */
export function sidecarPath(file: string, track: EmbeddedSubtitleTrack, format: string): string {
  const { dir, name } = path.parse(file);
  // Chinese of an unknown script gets no language: "chi" in a name means the preferred script.
  const language =
    track.resolvedLanguage && track.resolvedLanguage !== "zh"
      ? standardLangCode(track.resolvedLanguage, preferredChinese())
      : null;
  const flag = KIND_FLAG[track.kind];
  const labelled = [name, language, flag].filter(Boolean).join(".");
  // Keep the name readable by the scanner, which only strips known languages and flags.
  const readable = language !== null && stripLangSuffix(labelled) === name;
  const stem = readable ? labelled : flag ? `${name}.${flag}` : name;
  return path.join(dir, `${stem}.${format}`);
}

export function existingSidecar(): EmbeddedSubtitleError {
  return new EmbeddedSubtitleError(409, "A subtitle file with this name already exists.");
}

/** Where a track would be saved, refused when that name is taken. */
export function checkDestination(file: string, track: EmbeddedSubtitleTrack, format: string): string {
  const destination = sidecarPath(file, track, format);
  if (findAnyCase(destination)) throw existingSidecar();
  return destination;
}

export async function publishSubtitleSidecar(
  file: string,
  revision: string,
  destination: string,
  content: string,
  signal?: AbortSignal,
  beforePublish?: (staged: string) => Promise<void>,
): Promise<{ file: string }> {
  signal?.throwIfAborted();
  try {
    await stageSubtitleSidecar(destination, content, async (staged) => {
      if ((await embeddedVideoIdentity(file)).revision !== revision) {
        throw new EmbeddedSubtitleError(412, "The video changed.");
      }
      if (beforePublish) await beforePublish(staged);
      signal?.throwIfAborted();
      if (findAnyCase(destination)) throw existingSidecar();
      forgetCleanup(destination);
      await claimFileName(staged, destination);
    });
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "EEXIST") throw existingSidecar();
    if (code === "EROFS" || code === "EACCES")
      throw new EmbeddedSubtitleError(403, "SubSmelt cannot write to this video’s folder. Make the folder writable.");
    throw error;
  }
  return { file: path.basename(destination) };
}

/** Prepare the complete file privately on the destination filesystem before claiming its name. */
export async function stageSubtitleSidecar(
  destination: string,
  content: string,
  publish: (staged: string) => Promise<void>,
): Promise<void> {
  const temporary = await mkdtemp(path.join(path.dirname(destination), ".subsmelt-import-"));
  try {
    const staged = path.join(temporary, path.basename(destination));
    await writeFile(staged, content);
    shareFile(staged);
    await publish(staged);
  } finally {
    await rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
}
