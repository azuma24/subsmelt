import fs from "node:fs";
import path from "node:path";
import { copyCookiesInto } from "./cookies.js";
import { dateMediaFile, uploadedAt } from "./media-dates.js";
import type { MediaProfile } from "./playlists.js";
import type { VideoMetadata } from "./store.js";
import {
  classifyYtdlpError,
  downloadArgs,
  errorSummary,
  PROGRESS_PREFIX,
  runYtdlp,
  type YtdlpErrorClass,
} from "./ytdlp.js";
import { mkdirShared, shareFile } from "../shared-files.js";
import { belongsToStem, cleanTitle, freeStem, hasLegacyId, isMediaName, stemOf, videoStemIn } from "./file-names.js";

const MIN_TIMEOUT_MS = 60 * 60_000;
// The info JSON of one video is about 700 KB, nearly all of it format lists and expiring URLs.
// `cookies` holds the session cookie header whenever cookies were used, and must never reach the media folder.
const INFO_KEYS_DROPPED = [
  "formats",
  "requested_formats",
  "requested_downloads",
  "automatic_captions",
  "thumbnails",
  "http_headers",
  "url",
  "cookies",
];
const UPCOMING_RE = /(?:premieres|begin|starts?) in (\d+) (minute|hour|day|week)s?/i;
const UNIT_MS: Record<string, number> = { minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000 };
const DEFAULT_UPCOMING_MS = 3_600_000;

export type DownloadResult =
  | { ok: true; mediaFile: string; meta: VideoMetadata }
  | { ok: false; errorClass: YtdlpErrorClass; message: string };

export interface DownloadRequest {
  videoId: string;
  durationS: number | null;
  profile: MediaProfile;
  /** This video's own scratch folder, emptied first and removed afterwards. */
  tmpDir: string;
  /** The playlist folder the finished files move into. */
  destDir: string;
  onProgress: (pct: number) => void;
  signal?: AbortSignal;
}

/** The larger of an hour and twice the video's length. */
export function downloadTimeoutMs(durationS: number | null): number {
  return Math.max(MIN_TIMEOUT_MS, (durationS ?? 0) * 2000);
}

/** When to look again at a premiere or live stream, from yt-dlp's "Premieres in 5 hours". */
export function upcomingRetryAt(stderr: string, now: Date): string {
  const match = UPCOMING_RE.exec(stderr);
  const ms = match ? Number(match[1]) * UNIT_MS[match[2].toLowerCase()] : DEFAULT_UPCOMING_MS;
  return new Date(now.getTime() + ms).toISOString();
}

/**
 * Turns `[subsmelt-progress]` lines into one percentage for the whole
 * download. A video profile downloads two files (video, then audio), so each
 * file is half of the bar; a file yt-dlp did not announce widens the split.
 */
export function createProgressTracker(expectedFiles: number): (line: string) => number | null {
  const files: string[] = [];
  return (line) => {
    if (!line.startsWith(PROGRESS_PREFIX)) return null;
    let p: Record<string, unknown>;
    try {
      p = JSON.parse(line.slice(PROGRESS_PREFIX.length)) as Record<string, unknown>;
    } catch {
      return null;
    }
    const file = typeof p.filename === "string" ? p.filename : "";
    if (!files.includes(file)) files.push(file);
    const done = Number(p.downloaded_bytes);
    const total = Number(p.total_bytes) || Number(p.total_bytes_estimate);
    const fraction =
      p.status === "finished"
        ? 1
        : total > 0 && done >= 0
          ? Math.min(1, done / total)
          : Number(p.fragment_count) > 0
            ? Math.min(1, Number(p.fragment_index) / Number(p.fragment_count))
            : 0;
    const share = Math.max(expectedFiles, files.length);
    return Math.min(99, Math.floor(((files.indexOf(file) + fraction) / share) * 100));
  };
}

/**
 * The finished media file for a video in `dir`: the one under the stem its
 * info JSON or an old bracketed name gives, else one with the id in its name.
 */
export function findDownloadedMedia(dir: string, videoId: string): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const stem = videoStemIn(dir, names, videoId);
  const own = stem === null ? undefined : names.find((name) => isMediaName(name) && stemOf(name) === stem);
  return own ?? names.find((name) => name.includes(videoId) && isMediaName(name)) ?? null;
}

const PARTIAL_SUFFIX = ".subsmelt-partial";

/**
 * What a crashed run left in the playlist folder: removes half-copied files
 * of the video and returns the metadata of an info JSON already moved there.
 */
export function tidyPlaylistFolder(dir: string, videoId: string): VideoMetadata {
  let names: string[];
  try {
    const all = fs.readdirSync(dir);
    const stem = videoStemIn(dir, all, videoId);
    names = all.filter((name) => (stem !== null && belongsToStem(name, stem)) || hasLegacyId(name, videoId));
  } catch {
    return {};
  }
  for (const name of names.filter((n) => n.endsWith(PARTIAL_SUFFIX))) fs.rmSync(path.join(dir, name), { force: true });
  const info = names.find((name) => name.endsWith(".info.json"));
  return info ? slimInfo(path.join(dir, info)).meta : {};
}

async function moveFile(src: string, dest: string): Promise<void> {
  try {
    fs.renameSync(src, dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    // Another filesystem: copy under a name the existence check ignores, then rename into place.
    // Not copied synchronously: that would stop the whole server while a video is written.
    const staging = `${dest}${PARTIAL_SUFFIX}`;
    await fs.promises.copyFile(src, staging);
    fs.renameSync(staging, dest);
    fs.rmSync(src, { force: true });
  }
  shareFile(dest);
}

/**
 * The stem the video's files take in `destDir`: the one a crashed run already
 * gave them there, else its clean title, numbered when another video has it.
 */
function stemIn(destDir: string, videoId: string, title: string | null | undefined): string {
  const names = fs.existsSync(destDir) ? fs.readdirSync(destDir) : [];
  const own = videoStemIn(destDir, names, videoId);
  if (own !== null && !hasLegacyId(`${own}.`, videoId)) return own;
  return freeStem(names, cleanTitle(title ?? "", videoId), own);
}

/**
 * Moves every finished file into `destDir` under `stem`, the info JSON first
 * so a crash part-way leaves the video's name claimed, and the media file
 * last so a crash leaves no media file and the next run downloads again.
 * yt-dlp names each file "<id>.<rest>"; it becomes "<stem>.<rest>".
 */
async function moveFinished(
  srcDir: string,
  destDir: string,
  videoId: string,
  mediaFile: string,
  stem: string,
): Promise<string> {
  mkdirShared(destDir);
  const named = (name: string) => (name.startsWith(`${videoId}.`) ? `${stem}${name.slice(videoId.length)}` : name);
  const names = fs.readdirSync(srcDir).filter((name) => name !== mediaFile);
  const ordered = [
    ...names.filter((name) => name.endsWith(".info.json")),
    ...names.filter((name) => !name.endsWith(".info.json")),
  ];
  for (const name of [...ordered, mediaFile]) await moveFile(path.join(srcDir, name), path.join(destDir, named(name)));
  return named(mediaFile);
}

interface SlimInfo {
  meta: VideoMetadata;
  uploadedAt: Date | null;
}

/** Slims the info JSON in place and returns what the store keeps; a file that does not parse is deleted. */
function slimInfo(file: string): SlimInfo {
  let info: Record<string, unknown>;
  try {
    info = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    fs.rmSync(file, { force: true });
    return { meta: {}, uploadedAt: null };
  }
  for (const key of INFO_KEYS_DROPPED) delete info[key];
  fs.writeFileSync(file, JSON.stringify(info));
  const uploaded = typeof info.upload_date === "string" && /^\d{8}$/.test(info.upload_date) ? info.upload_date : null;
  return {
    meta: {
      title: typeof info.title === "string" ? info.title : null,
      channel:
        typeof info.channel === "string" ? info.channel : typeof info.uploader === "string" ? info.uploader : null,
      durationS: typeof info.duration === "number" ? Math.round(info.duration) : null,
      publishedAt: uploaded ? `${uploaded.slice(0, 4)}-${uploaded.slice(4, 6)}-${uploaded.slice(6, 8)}` : null,
    },
    uploadedAt: uploadedAt(info),
  };
}

async function runOnce(
  req: DownloadRequest,
  cookies: string | null,
  codecPreference: boolean,
): Promise<DownloadResult> {
  const partDir = path.join(req.tmpDir, "part");
  const outDir = path.join(req.tmpDir, "out");
  for (const dir of [partDir, outDir]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }
  const track = createProgressTracker(req.profile.type === "video" ? 2 : 1);
  const args = downloadArgs({
    videoId: req.videoId,
    profile: req.profile,
    codecPreference,
    tmpDir: partDir,
    homeDir: outDir,
    cookiesPath: cookies ?? undefined,
  });
  const timeoutMs = downloadTimeoutMs(req.durationS);
  const result = await runYtdlp(args, {
    timeoutMs,
    signal: req.signal,
    onStdoutLine: (line) => {
      const pct = track(line);
      if (pct !== null) req.onProgress(pct);
    },
  });
  if (result.timedOut)
    return {
      ok: false,
      errorClass: "other",
      message: `Download timed out after ${Math.round(timeoutMs / 60_000)} minutes`,
    };
  if (result.code !== 0)
    return {
      ok: false,
      errorClass: classifyYtdlpError(result.stderr),
      message: errorSummary(result.stderr, result.code),
    };

  const mediaFile = findDownloadedMedia(outDir, req.videoId);
  if (!mediaFile) return { ok: false, errorClass: "other", message: "yt-dlp finished without writing a media file" };
  const infoFile = fs.readdirSync(outDir).find((name) => name.endsWith(".info.json"));
  const info = infoFile ? slimInfo(path.join(outDir, infoFile)) : { meta: {}, uploadedAt: null };
  const stem = stemIn(req.destDir, req.videoId, info.meta.title);
  const placed = await moveFinished(outDir, req.destDir, req.videoId, mediaFile, stem);
  // yt-dlp's own --mtime takes the HTTP Last-Modified header, not the upload time.
  if (info.uploadedAt) await dateMediaFile(path.join(req.destDir, placed), info.uploadedAt);
  return { ok: true, mediaFile: placed, meta: info.meta };
}

/**
 * Downloads one video into its scratch folder and moves the result into the
 * playlist folder. A format error gets one more try without the codec
 * preference. The scratch folder, cookie copy included, is gone afterwards.
 */
export async function downloadVideo(req: DownloadRequest): Promise<DownloadResult> {
  fs.rmSync(req.tmpDir, { recursive: true, force: true });
  fs.mkdirSync(req.tmpDir, { recursive: true });
  try {
    const cookies = copyCookiesInto(req.tmpDir);
    const first = await runOnce(req, cookies, true);
    if (first.ok || first.errorClass !== "format" || req.signal?.aborted) return first;
    return await runOnce(req, cookies, false);
  } finally {
    fs.rmSync(req.tmpDir, { recursive: true, force: true });
  }
}
