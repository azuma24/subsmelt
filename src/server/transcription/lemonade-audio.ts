import { execFile } from "node:child_process";
import { open } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const RATE = 16_000;
const HOP = RATE / 10;
const PIECE = 60 * RATE;
/** A cut may move back this far to land in a pause. */
const SEARCH = 20 * RATE;
/** Never leave a last piece too short to recognize. */
const TAIL = 5 * RATE;
/** About -60 dBFS: digital silence and dither, but not a whisper. */
const SILENT_PEAK = 33;

export interface AudioPiece {
  startSeconds: number;
  endSeconds: number;
  totalSeconds: number;
  silent: boolean;
  wav: Blob;
}

/** The middle of the quietest 0.3 seconds near the end of a full piece. */
function quietestCut(samples: Int16Array): number {
  const energy: number[] = [];
  for (let at = PIECE - SEARCH; at < PIECE; at += HOP) {
    let sum = 0;
    for (let i = at; i < at + HOP; i++) sum += samples[i] * samples[i];
    energy.push(sum);
  }
  let best = 1;
  const around = (i: number) => energy[i - 1] + energy[i] + energy[i + 1];
  for (let i = 2; i < energy.length - 1; i++) if (around(i) < around(best)) best = i;
  return PIECE - SEARCH + best * HOP + HOP / 2;
}

function wav(samples: Int16Array<ArrayBuffer>): Blob {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + samples.byteLength, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(samples.byteLength, 40);
  return new Blob([header, samples]);
}

/**
 * Whisper Large v3 can start repeating one line and, because it reads its own
 * earlier text, never stop: 8 of 12 runs of a 21-minute file did. Pieces of up
 * to a minute, cut in pauses, start it afresh each time.
 */
export async function* audioPieces(packed: string, signal?: AbortSignal): AsyncGenerator<AudioPiece> {
  const raw = path.join(path.dirname(packed), "audio.pcm");
  await promisify(execFile)(
    process.env.SUBSMELT_FFMPEG || "ffmpeg",
    ["-nostdin", "-loglevel", "error", "-i", packed, "-ac", "1", "-ar", String(RATE), "-f", "s16le", raw],
    { signal, killSignal: "SIGKILL" },
  );
  const file = await open(raw);
  try {
    const total = Math.floor((await file.stat()).size / 2);
    for (let start = 0; start < total; ) {
      const last = total - start <= PIECE + TAIL;
      const window = new Int16Array(last ? total - start : PIECE);
      await file.read(window, 0, window.byteLength, start * 2);
      const samples = last ? window : window.slice(0, quietestCut(window));
      const end = start + samples.length;
      yield {
        startSeconds: start / RATE,
        endSeconds: end / RATE,
        totalSeconds: total / RATE,
        silent: samples.every((sample) => Math.abs(sample) < SILENT_PEAK),
        wav: wav(samples),
      };
      start = end;
    }
  } finally {
    await file.close();
  }
}
