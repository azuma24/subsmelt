import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const hasFfmpeg = ["ffmpeg", "ffprobe"].every((tool) => spawnSync(tool, ["-version"]).status === 0);
export const requireFfmpeg = { skip: !hasFfmpeg && "FFmpeg and FFprobe are required for media fixtures" };

export interface FixtureTrack {
  /** One line a second. */
  lines: string[];
  language?: string;
  title?: string;
  /** FFmpeg disposition flags, such as "forced" or "default+comment". */
  flags?: string;
  codec?: "srt" | "ass";
  /** The cue count MKVToolNix would have written, for a track that stands for a long one. */
  cues?: number;
}

const clock = (second: number, ms: number) =>
  `${new Date(second * 1000).toISOString().slice(11, 19)},${String(ms).padStart(3, "0")}`;

export const srtOf = (lines: readonly string[]): string =>
  lines.map((line, i) => `${i + 1}\n${clock(i, 100)} --> ${clock(i, 900)}\n${line}\n`).join("\n");

/** An MKV (or whatever the name says) with a few black frames and the given subtitle tracks, from stream 1 on. */
export function makeVideo(file: string, tracks: readonly FixtureTrack[], seconds = 4): void {
  const work = mkdtempSync(path.join(os.tmpdir(), "subsmelt-fixture-"));
  try {
    const inputs = tracks.map((track, i) => {
      const input = path.join(work, `${i}.srt`);
      writeFileSync(input, srtOf(track.lines));
      return input;
    });
    execFileSync("ffmpeg", [
      ...["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", `color=s=16x16:r=1:d=${seconds}`],
      ...inputs.flatMap((input) => ["-i", input]),
      ...["-map", "0:v", "-c:v", "ffv1"],
      ...tracks.flatMap((track, i) => [
        ...["-map", `${i + 1}:s`, `-c:s:${i}`, track.codec === "ass" ? "ass" : "copy"],
        ...(track.language ? [`-metadata:s:s:${i}`, `language=${track.language}`] : []),
        ...(track.title ? [`-metadata:s:s:${i}`, `title=${track.title}`] : []),
        ...(track.cues === undefined ? [] : [`-metadata:s:s:${i}`, `NUMBER_OF_FRAMES=${track.cues}`]),
        ...[`-disposition:s:${i}`, track.flags ?? "0"],
      ]),
      file,
    ]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** A subtitle track of pictures: one small PGS image and the frame that clears it. */
export function pictureTrack(file: string): void {
  const segment = (pts: number, type: number, hex = "") => {
    const payload = Buffer.from(hex, "hex");
    const header = Buffer.alloc(13);
    header.write("PG");
    header.writeUInt32BE(pts, 2);
    header.writeUInt32BE(pts, 6);
    header[10] = type;
    header.writeUInt16BE(payload.length, 11);
    return Buffer.concat([header, payload]);
  };
  writeFileSync(
    file,
    Buffer.concat([
      segment(90_000, 0x16, "07800438100001800000010000000000100010"),
      segment(90_000, 0x17, "01000010001000040002"),
      segment(90_000, 0x14, "0000001080800001eb8080ff"),
      segment(90_000, 0x15, "000000c000001000040002010101010000010101010000"),
      segment(90_000, 0x80),
      segment(270_000, 0x16, "0780043810000200000000"),
      segment(270_000, 0x80),
    ]),
  );
}

export function makePictureVideo(file: string, language = "eng"): void {
  const work = mkdtempSync(path.join(os.tmpdir(), "subsmelt-fixture-"));
  try {
    const input = path.join(work, "track.sup");
    pictureTrack(input);
    execFileSync("ffmpeg", [
      ...["-nostdin", "-y", "-v", "error", "-i", input, "-map", "0:s", "-c:s", "copy"],
      ...["-metadata:s:s:0", `language=${language}`, file],
    ]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export async function until(done: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
