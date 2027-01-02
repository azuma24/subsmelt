import { heldCount, type HeldFolder, type HoldReason, type ScanHold } from "../shared/scan-hold.js";
import { listJobPathsAndStatuses } from "./db.js";
import { logger } from "./logger.js";
import { topFolder, type ScannedFile } from "./scanner.js";
import { broadcast } from "./sse.js";
import { transcriptionHistory } from "./transcription-history.js";
import { transcriptionWork, type WorkInput } from "./transcription/work.js";

export interface ScanWork {
  key: string;
  folder: string | null;
  kind: "translations" | "transcriptions";
}

export function scanWork(files: ScannedFile[], transcripts: WorkInput[]): ScanWork[] {
  const work: ScanWork[] = [];
  for (const file of files) {
    if (file.leftAlone) continue;
    for (const taskId of file.tracks?.source?.newTasks ?? []) {
      const video = file.videoPath ?? "";
      work.push({ key: `translate\0${video}\0${taskId}`, folder: topFolder(video), kind: "translations" });
    }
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
  for (const { input } of transcripts) {
    work.push({ key: `transcribe\0${input}`, folder: topFolder(input), kind: "transcriptions" });
  }
  return work;
}

export interface EarlierWork {
  queuedByFolder: ReadonlyMap<string | null, number>;
  foldersWithHistory: ReadonlySet<string>;
}

export function earlierWork(startsOnItsOwn: (file: string) => boolean): EarlierWork {
  const queuedByFolder = new Map<string | null, number>();
  const foldersWithHistory = new Set<string>();
  const note = (file: string, queued: boolean) => {
    const folder = topFolder(file);
    if (folder !== null) foldersWithHistory.add(folder);
    if (queued && startsOnItsOwn(file)) queuedByFolder.set(folder, (queuedByFolder.get(folder) ?? 0) + 1);
  };
  for (const job of listJobPathsAndStatuses()) {
    note(job.srt_path, job.status === "pending" && job.batch_id === null);
  }
  for (const item of transcriptionWork.store.list()) {
    if (item.kind === "file") note(item.input, item.status === "queued");
  }
  for (const attempt of transcriptionHistory.listRecent(Number.POSITIVE_INFINITY)) note(attempt.inputPath, false);
  return { queuedByFolder, foldersWithHistory };
}

export interface PlannedHold {
  folder: string | null;
  reason: HoldReason;
  work: ScanWork[];
}

export function planHolds(
  work: ScanWork[],
  {
    limit,
    release,
    decided,
    queuedByFolder,
  }: {
    limit: number;
    release: "all" | ReadonlySet<string | null>;
    decided: ReadonlySet<string>;
    queuedByFolder: EarlierWork["queuedByFolder"];
  },
): PlannedHold[] {
  if (limit <= 0 || release === "all") return [];
  const byFolder = new Map<string | null, ScanWork[]>();
  for (const item of work) {
    const items = byFolder.get(item.folder) ?? [];
    items.push(item);
    byFolder.set(item.folder, items);
  }
  const held: PlannedHold[] = [];
  for (const [folder, items] of byFolder) {
    if (items.length + (queuedByFolder.get(folder) ?? 0) <= limit || release.has(folder)) continue;
    const reason = folder === null || decided.has(folder) ? "over_limit" : "new_folder";
    held.push({ folder, reason, work: items });
  }
  return held;
}

let limitShown = 0;
let held = new Map<string | null, { entry: HeldFolder; keys: ReadonlySet<string> }>();

export function getScanHold(): ScanHold {
  const size = (entry: HeldFolder) => heldCount(entry);
  const folders = [...held.values()]
    .map(({ entry }) => entry)
    .sort((a, b) => size(b) - size(a) || (a.folder ?? "").localeCompare(b.folder ?? ""));
  return { limit: limitShown, folders };
}

function update(next: typeof held, limit: number): void {
  const before = JSON.stringify(getScanHold());
  held = next;
  limitShown = limit;
  const after = getScanHold();
  if (JSON.stringify(after) !== before) broadcast("scan:hold", after);
}

export function recordHolds(planned: PlannedHold[], limit: number, { reopenHidden }: { reopenHidden: boolean }): void {
  const next: typeof held = new Map();
  for (const { folder, reason, work } of planned) {
    const keys = new Set(work.map((item) => item.key));
    const previous = held.get(folder);
    const grew = !previous || [...keys].some((key) => !previous.keys.has(key));
    const staysHidden = previous?.entry.notice === "hidden" && !grew && !reopenHidden;
    const count = (kind: ScanWork["kind"]) => work.filter((item) => item.kind === kind).length;
    next.set(folder, {
      entry: {
        folder,
        reason,
        translations: count("translations"),
        transcriptions: count("transcriptions"),
        notice: staysHidden ? "hidden" : "shown",
      },
      keys: staysHidden ? previous.keys : keys,
    });
    if (!previous) {
      logger.info(
        "scan",
        `Held back ${work.length} new items in ${folder ?? "the media folder"}, over the limit of ${limit}`,
      );
    }
  }
  update(next, limit);
}

export function hideHeldFolders(folders: "all" | (string | null)[]): ScanHold {
  const next = new Map(held);
  for (const [folder, value] of held) {
    if (folders === "all" || folders.includes(folder))
      next.set(folder, { ...value, entry: { ...value.entry, notice: "hidden" } });
  }
  update(next, limitShown);
  return getScanHold();
}
