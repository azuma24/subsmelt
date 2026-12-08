import fs from "node:fs";
import path from "node:path";
import { preferredChinese, type TranslationTask } from "../config.js";
import { errorMessage } from "../errors.js";
import { fileLangCodes } from "../language-codes.js";
import { logger } from "../logger.js";
import { SUBTITLE_EXTENSIONS, VIDEO_EXTENSIONS } from "../media-paths.js";
import { stripLangSuffix } from "../output-names.js";
import { getTitle, loadTitleSidecar, pruneTitleSidecarQueued, type TitleSidecar } from "../translator/title-sidecar.js";
import { mediaRelativePath, pathIsInScope, type WalkedFiles } from "./walk.js";

/** A media file's title bases: its stem, and for a subtitle also the stem without its language suffix. */
function addTitleBases(bases: Set<string>, name: string): void {
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  bases.add(stem);
  if (SUBTITLE_EXTENSIONS.has(ext.toLowerCase())) bases.add(stripLangSuffix(stem));
}

/** The bases the walk saw in `dir` plus any media written there since, or null when it cannot be read. */
function basesOnDisk(dir: string, walked: Set<string>): Set<string> | null {
  try {
    const current = new Set(walked);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith(".")) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (VIDEO_EXTENSIONS.has(ext) || SUBTITLE_EXTENSIONS.has(ext)) addTitleBases(current, entry.name);
    }
    return current;
  } catch (e) {
    logger.warn("scan", `Title sidecar prune skipped: ${dir} — ${errorMessage(e) || e}`);
    return null;
  }
}

/** The title sidecars one plan reads, and the media bases present per walked folder. */
export class ScanTitles {
  private readonly sidecars = new Map<string, TitleSidecar>();
  private readonly basesByDir = new Map<string, Set<string>>();

  /** Every video and subtitle counts, task outputs included, before any title is pruned. */
  constructor(mediaRoot: string, walked: WalkedFiles, mediaFiles: string[]) {
    for (const dir of walked.directories) {
      if (!pathIsInScope(mediaRelativePath(mediaRoot, dir), walked.skippedFolders)) this.basesByDir.set(dir, new Set());
    }
    for (const file of mediaFiles) {
      const bases = this.basesByDir.get(path.dirname(file));
      if (bases) addTitleBases(bases, file);
    }
  }

  addBase(dir: string, base: string): void {
    const bases = this.basesByDir.get(dir) ?? new Set<string>();
    this.basesByDir.set(dir, bases.add(base));
  }

  /** The translated title saved next to an output; titles saved under an older spelling of the language still show. */
  titleFor(outputPath: string, titleBase: string, task: TranslationTask): string | null {
    return (
      fileLangCodes(task, preferredChinese())
        .map((code) => getTitle(this.sidecar(path.dirname(outputPath)), titleBase, code))
        .find(Boolean) ?? null
    );
  }

  /**
   * Drops sidecar titles for media that no longer exists in the walked
   * folders. Queued behind the per-directory title lock so a prune never
   * interleaves with an in-flight title write from the queue; the folder is
   * read again under that lock, as the walk may predate a title write.
   */
  prune(signal?: AbortSignal): void {
    for (const [dir, bases] of this.basesByDir) {
      void pruneTitleSidecarQueued(dir, () => (signal?.aborted ? null : basesOnDisk(dir, bases))).catch((e) => {
        logger.warn("scan", `Title sidecar prune failed: ${dir} — ${errorMessage(e) || e}`);
      });
    }
  }

  private sidecar(dir: string): TitleSidecar {
    const cached = this.sidecars.get(dir);
    if (cached) return cached;
    const loaded = loadTitleSidecar(dir);
    this.sidecars.set(dir, loaded);
    return loaded;
  }
}
