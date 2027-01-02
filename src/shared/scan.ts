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
  /** Set when SubSmelt copied this file out of the video. */
  extracted?: true;
  tasks: ScannedTask[];
}

export interface LeftAlone {
  reason: "manual" | "before_new_only";
  folder: string;
}

/** What a scan does with the subtitle tracks inside a video. */
export interface ScannedTracks {
  /** Files it extracts beside the video: a target language already inside, or one the settings list. */
  extract: string[];
  /** The track it translates from, when no subtitle lies beside the video, and the tasks still to start. */
  source: { file: string; newTasks: number[] } | null;
}

export interface ScannedFile {
  videoPath: string | null;
  videoName: string | null;
  videoMtime: number | null;
  /** Source subtitle mtime for an orphan; absent in older scan responses. */
  subtitleMtime?: number | null;
  subtitles: ScannedSubtitle[];
  intake?: SubtitleIntakeDecision;
  tracks?: ScannedTracks;
  leftAlone?: LeftAlone;
}

export interface ScanResult {
  files: ScannedFile[];
  newJobs: number;
  /** In a preview: videos whose tracks were not read yet, so the scan may extract instead of translate. */
  uncheckedVideos: number;
  /** The jobs of deleted subtitles this scan removed; in a preview, the ones a scan would remove. */
  removedJobs: number;
  totalSubtitles: number;
  /** False when one or more directories could not be read. */
  complete: boolean;
  errors: { path: string; message: string }[];
  /** Dates of the rows the client adds for jobs whose subtitle the scan did not list, keyed by subtitle: the video's mtime, else the subtitle's. */
  jobRowMtimes: Record<string, number | null>;
  /** The subtitles and outputs, of jobs whose subtitle the scan did not list, that are certainly not on disk. An emptied folder, which an unmounted share looks like, names none. */
  missingJobPaths: string[];
  /** When the scan read the jobs, on the clock of their `updated_at`: a job changed since is not judged by `missingJobPaths`. */
  scannedAt: string;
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
