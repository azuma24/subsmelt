import type { SubtitleIntakeDecision } from "./subtitle-intake.js";

export type ScanTaskState = "done" | "pending" | "translating" | "error" | "skipped" | "new";

/** One task's standing for one source subtitle. */
export interface ScannedTask {
  taskId: number;
  targetLang: string;
  langCode: string;
  outputPath: string;
  outputName: string;
  status: ScanTaskState;
  jobId: number | null;
  translatedTitle: string | null;
  /** The translation is on disk, in any spelling: a "skipped" without it means another subtitle owns the output. */
  outputExists: boolean;
}

export interface ScannedSubtitle {
  srtPath: string;
  srtName: string;
  tasks: ScannedTask[];
}

export interface LeftAlone {
  reason: "manual" | "before_new_only";
  folder: string;
}

export interface ScannedFile {
  videoPath: string | null;
  videoName: string | null;
  videoMtime: number | null;
  /** Source subtitle mtime for an orphan; absent in older scan responses. */
  subtitleMtime?: number | null;
  subtitles: ScannedSubtitle[];
  intake?: SubtitleIntakeDecision;
  leftAlone?: LeftAlone;
}

export interface ScanResult {
  files: ScannedFile[];
  newJobs: number;
  totalSubtitles: number;
  /** False when one or more directories could not be read. */
  complete: boolean;
  errors: { path: string; message: string }[];
}

export interface FolderCounts {
  videos: number;
  subtitles: number;
  pendingJobs: number;
  completeJobs: number;
  errorJobs: number;
}

export interface FolderNode {
  name: string;
  path: string;
  counts: FolderCounts;
  children: FolderNode[];
}
