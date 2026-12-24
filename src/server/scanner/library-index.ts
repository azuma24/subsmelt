import path from "node:path";
import type { TranslationTask } from "../config.js";
import { caseKey, SUBTITLE_EXTENSIONS, VIDEO_EXTENSIONS } from "../media-paths.js";
import { stripLangSuffix, taskOutputNames } from "../output-names.js";

/** The walked files, with each subtitle paired to its video by folder and stem. */
export class LibraryIndex {
  readonly videoFiles: string[] = [];
  readonly srtFiles: string[];
  private readonly videosByStem = new Map<string, string>();
  // The walk is the truth for what exists: every output file this scan could
  // ask about lives in a walked directory, so membership here answers
  // fs.existsSync without one syscall per subtitle per task.
  // Lower-cased path to the real one: a task's output matches in any case.
  private readonly scannedFiles: Map<string, string>;

  constructor(readonly files: string[]) {
    this.scannedFiles = new Map(files.map((f) => [caseKey(f), f]));
    for (const f of files) {
      const ext = path.extname(f);
      if (!VIDEO_EXTENSIONS.has(ext.toLowerCase())) continue;
      // The real extension, not the lower-cased one: "Movie.MKV" has the stem "Movie".
      this.videosByStem.set(`${path.dirname(f)}/${path.basename(f, ext)}`, f);
      this.videoFiles.push(f);
    }
    this.srtFiles = files.filter((f) => SUBTITLE_EXTENSIONS.has(path.extname(f).toLowerCase()));
  }

  videoWithStem(dir: string, stem: string): string | undefined {
    return this.videosByStem.get(`${dir}/${stem}`);
  }

  /** The video a subtitle belongs to: the same stem, or the stem without its language suffix. */
  matchingVideo(srtPath: string): string | null {
    const stem = path.basename(srtPath, path.extname(srtPath));
    const dir = path.dirname(srtPath);
    return this.videoWithStem(dir, stem) ?? this.videoWithStem(dir, stripLangSuffix(stem)) ?? null;
  }

  /** The walked file at this path in any case, or null when the walk did not see one. */
  scannedPath(file: string): string | null {
    return this.scannedFiles.get(caseKey(file)) ?? null;
  }

  /** The output a task already wrote for a subtitle, under any name the task writes. */
  existingOutput(srtPath: string, task: TranslationTask): string | null {
    const dir = path.dirname(srtPath);
    for (const name of taskOutputNames(srtPath, task)) {
      const file = this.scannedPath(path.join(dir, name));
      if (file) return file;
    }
    return null;
  }

  /** A subtitle the intake extracted from its video during this walk. */
  addImported(srtPath: string): void {
    this.srtFiles.push(srtPath);
    this.scannedFiles.set(caseKey(srtPath), srtPath);
  }
}
