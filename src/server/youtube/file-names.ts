import fs from "node:fs";
import path from "node:path";

/**
 * Downloads are named after their title alone: "<title>.<ext>", with the
 * video's subtitles, translations and info JSON beside it under the same stem.
 * Names written before 1.0.5 end in " [<id>]"; they are still recognised.
 */

// A title is cut to this many UTF-8 bytes, so a stem and its longest suffix stay well under 255.
const MAX_STEM_BYTES = 120;
const MEDIA_EXTENSIONS = new Set([".mp4", ".mkv", ".webm", ".m4a", ".opus", ".ogg", ".mka"]);
const INFO_SUFFIX = ".info.json";
// Windows and SMB refuse these in a name; control characters too.
const REFUSED = /[<>"/\\?*\p{Cc}]/gu;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;
// The id sits in the first bytes of a yt-dlp info JSON; a slimmed one is a few KB.
const INFO_HEAD_BYTES = 4096;
const INFO_ID = /"id"\s*:\s*"([^"\\]+)"/;

export const isMediaName = (name: string): boolean => MEDIA_EXTENSIONS.has(path.extname(name).toLowerCase());

/** The stem of a stored media path: its name without the extension. */
export const stemOf = (file: string): string => path.basename(file, path.extname(file));

/** True when `name` is the file `stem` names or one of its companions ("<stem>.eng.srt"). */
export const belongsToStem = (name: string, stem: string): boolean => name.startsWith(`${stem}.`);

/** True when the name was written before 1.0.5, with the video id in brackets before its extensions. */
export const hasLegacyId = (name: string, videoId: string): boolean => name.includes(`[${videoId}].`);

function cutToBytes(text: string, max: number): string {
  let out = "";
  let bytes = 0;
  for (const char of text) {
    bytes += Buffer.byteLength(char);
    if (bytes > max) break;
    out += char;
  }
  return out;
}

/**
 * A title as a file name every share accepts: ":" reads " -", "|" reads "-",
 * the other refused characters go, and no name ends in a dot or a space.
 * Letters of any script stay as they are.
 */
export function cleanTitle(title: string, fallback: string): string {
  const cleaned = title
    .replace(/\s*:\s*/g, " - ")
    .replace(/\s*\|\s*/g, " - ")
    .replace(REFUSED, "")
    .replace(/\s+/g, " ")
    .replace(/( - )+/g, " - ")
    .trim();
  const cut = cutToBytes(cleaned, MAX_STEM_BYTES)
    .replace(/^[.\s-]+/, "")
    .replace(/[.\s-]+$/, "");
  if (!cut) return fallback;
  return RESERVED.test(cut) ? `${cut}_` : cut;
}

/** The video id an info JSON names, read from its first bytes; null when it names none. */
export function infoVideoId(file: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const head = Buffer.alloc(INFO_HEAD_BYTES);
    const read = fs.readSync(fd, head, 0, INFO_HEAD_BYTES, 0);
    return INFO_ID.exec(head.subarray(0, read).toString("utf8"))?.[1] ?? null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * The stem this video's files have in `names` of `dir`: the one whose info JSON
 * names the video, else an old name with its id in brackets. Null when none.
 */
export function videoStemIn(dir: string, names: readonly string[], videoId: string): string | null {
  for (const name of names) {
    if (name.endsWith(INFO_SUFFIX) && infoVideoId(path.join(dir, name)) === videoId)
      return name.slice(0, -INFO_SUFFIX.length);
  }
  const legacy = names.find((name) => hasLegacyId(name, videoId));
  return legacy ? legacy.slice(0, legacy.indexOf(`[${videoId}].`) + videoId.length + 2) : null;
}

/** The stems other videos hold in the folder: each media file's and each info JSON's. */
function stemsHeld(names: readonly string[], except: string | null): Set<string> {
  const stems = new Set<string>();
  for (const name of names) {
    if (name.endsWith(INFO_SUFFIX)) stems.add(name.slice(0, -INFO_SUFFIX.length));
    else if (isMediaName(name)) stems.add(stemOf(name));
  }
  if (except !== null) stems.delete(except);
  return stems;
}

// Two stems clash when one would claim the other's files: "Talk" and "Talk.part 2" both own "Talk.part 2.mp4".
const clashes = (a: string, b: string) => {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x === y || x.startsWith(`${y}.`) || y.startsWith(`${x}.`);
};
const extendsAny = (stem: string, held: readonly string[]) =>
  held.some((other) => stem.toLowerCase().startsWith(`${other.toLowerCase()}.`));
// More videos of one title than this in one folder is a fault, not a folder.
const MAX_NUMBER = 1000;

/**
 * A stem for a video in a folder that already holds `names`: its clean title,
 * or "<title> (2)" and on when another video holds that name. A title that
 * would only extend another's past a dot ("Serenity 7.4" beside "Serenity 7")
 * has its dots read "-", since no number could part the two. `own` is a stem
 * the video already has there, which it keeps the right to.
 */
export function freeStem(names: readonly string[], title: string, own: string | null = null): string {
  const held = [...stemsHeld(names, own)];
  // A subtitle left by a deleted video still holds its name: no file may be overwritten.
  const others = names.filter((name) => own === null || !belongsToStem(name, own)).map((name) => name.toLowerCase());
  const base = extendsAny(title, held) ? title.replace(/\./g, "-") : title;
  for (let n = 1; n <= MAX_NUMBER; n++) {
    const candidate = n === 1 ? base : `${base} (${n})`;
    const key = `${candidate.toLowerCase()}.`;
    if (!held.some((stem) => clashes(stem, candidate)) && !others.some((name) => name.startsWith(key)))
      return candidate;
  }
  throw new Error(`More than ${MAX_NUMBER} videos named ${title} in one folder`);
}
