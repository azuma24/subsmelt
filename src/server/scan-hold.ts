import path from "node:path";
import { heldTotal, type HeldFolder, type HeldScan, type ScanHold } from "../shared/scan-hold.js";
import { logger } from "./logger.js";
import { MEDIA_DIR, type ScanResult } from "./scanner.js";
import { broadcast } from "./sse.js";
import type { WorkInput } from "./transcription/work.js";

export interface ScanWork {
  key: string;
  folder: string | null;
  kind: "translations" | "transcriptions";
}

type HoldState = { status: "clear" } | { status: "held" | "dismissed"; scan: HeldScan; keys: ReadonlySet<string> };

let state: HoldState = { status: "clear" };

function topFolder(file: string): string | null {
  const parts = path.relative(path.resolve(MEDIA_DIR), file).split(path.sep);
  return parts.length > 1 ? parts[0] : null;
}

export function scanWork(draft: ScanResult, transcripts: WorkInput[], autoTranslate: boolean): ScanWork[] {
  const work: ScanWork[] = [];
  if (autoTranslate) {
    for (const file of draft.files) {
      for (const subtitle of file.subtitles) {
        for (const task of subtitle.tasks) {
          if (task.status !== "new") continue;
          work.push({
            key: `translate\0${subtitle.srtPath}\0${task.taskId}`,
            folder: topFolder(subtitle.srtPath),
            kind: "translations",
          });
        }
      }
    }
  }
  for (const { input } of transcripts) {
    work.push({ key: `transcribe\0${input}`, folder: topFolder(input), kind: "transcriptions" });
  }
  return work;
}

function largestFoldersFirst(work: ScanWork[]): HeldFolder[] {
  const byFolder = new Map<string | null, HeldFolder>();
  for (const { folder, kind } of work) {
    const entry = byFolder.get(folder) ?? { folder, translations: 0, transcriptions: 0 };
    entry[kind] += 1;
    byFolder.set(folder, entry);
  }
  const size = (entry: HeldFolder) => entry.translations + entry.transcriptions;
  return [...byFolder.values()].sort((a, b) => size(b) - size(a) || (a.folder ?? "").localeCompare(b.folder ?? ""));
}

export function getScanHold(): ScanHold {
  return state.status === "clear" ? state : { status: state.status, scan: state.scan };
}

function update(next: HoldState): void {
  const before = JSON.stringify(getScanHold());
  state = next;
  const after = getScanHold();
  if (JSON.stringify(after) !== before) broadcast("scan:hold", after);
}

export function holdScan(work: ScanWork[], limit: number, { reopenDismissed }: { reopenDismissed: boolean }): void {
  const keys = new Set(work.map((item) => item.key));
  const scan: HeldScan = { limit, folders: largestFoldersFirst(work) };
  const previous = state;
  const grew = previous.status === "clear" || [...keys].some((key) => !previous.keys.has(key));
  if (previous.status === "dismissed" && !grew && !reopenDismissed) {
    update({ status: "dismissed", scan, keys: previous.keys });
    return;
  }
  if (previous.status !== "held") {
    logger.info("scan", `Scan held back: ${heldTotal(scan)} new items, over the limit of ${limit}`);
  }
  update({ status: "held", scan, keys });
}

export function clearScanHold(): void {
  if (state.status !== "clear") update({ status: "clear" });
}

export function dismissScanHold(): ScanHold {
  if (state.status === "held") update({ ...state, status: "dismissed" });
  return getScanHold();
}
