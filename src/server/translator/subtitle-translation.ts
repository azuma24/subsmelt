import fs from "node:fs";
import path from "node:path";
import type { JobPreview } from "../../shared/jobs.js";
import { logger } from "../logger.js";
import { errorMessage } from "../errors.js";
import { assertMediaPathAllowed } from "../transcription/request.js";
import { controlledAbortError } from "./ai-client.js";
import { cuesOf, normalizeTimeToMs, type ParsedSubtitle } from "./convert.js";
import { translatedCueText } from "./cue-edits.js";
import { loadCueProgress, removeCueProgress, type SavedReview, saveCueProgress } from "./cue-progress.js";
import type { TranslateFileOptions } from "./engine.js";
import { isBlankCueText } from "./cues.js";
import type { ReviewProgress } from "./review-pass.js";
import type { ReviewReport } from "./review-job.js";
import { parseSubtitle, readSubtitleFileText, saveTranslated, type SubtitleCue } from "./utils.js";

/** Suffix for in-progress translations. */
export const PARTIAL_SUFFIX = ".part";

/** Path incremental saves are written to while a translation is in flight. */
export function partialOutputPath(outputPath: string): string {
  return `${outputPath}${PARTIAL_SUFFIX}`;
}

/** Drop the in-flight `.part` of a job that no longer exists; a no-op when there is none. */
export function removePartialOutput(outputPath: string): void {
  fs.rmSync(partialOutputPath(outputPath), { force: true });
  removeCueProgress(outputPath);
}

/** Prefer the in-flight `.part` file so Preview can show cues before the job finishes. */
export function resolveTranslatedOutputPath(outputPath: string): string {
  const partial = partialOutputPath(outputPath);
  try {
    if (fs.existsSync(partial)) return partial;
  } catch {
    // Fall through to the finished path.
  }
  return outputPath;
}

/** Each cue's source as the chunks send it: "" for a blank cue, and in `flat` with its line breaks folded. */
export interface CueSources {
  texts: string[];
  flat: string[];
}

type CueField = "text" | "translatedText";

export type LiveSubtitlePreview = Pick<
  JobPreview,
  "lines" | "completedLines" | "stage" | "translationElapsedMs" | "resumedLines"
>;

/** Lines of a finished file that do not read as translated. */
export interface TranslationReport {
  /** Lines every connection declined, which kept their source text. */
  keptSource: number;
  /** Lines the model sent back untranslated, retried or not, which kept its answer. */
  untranslated: number;
  review?: ReviewReport;
}

type OutputOptions = Pick<
  TranslateFileOptions,
  "srtPath" | "outputPath" | "keepExistingOutput" | "mediaDir" | "resumeKey" | "onProgress" | "onResumed"
>;

/** The output path, checked against the media folder on every write. */
function checkedOutputPath(opts: OutputOptions): string {
  return opts.mediaDir
    ? path.join(assertMediaPathAllowed(path.dirname(opts.outputPath), opts.mediaDir), path.basename(opts.outputPath))
    : opts.outputPath;
}

/**
 * One subtitle file's cues, the translations they have so far, and the files
 * they are saved to. Incremental progress goes to the `.part` file and stays
 * separate until the complete output is published. Every write to a cue's
 * translation and to the progress count goes through this object.
 */
export class SubtitleTranslation {
  readonly cues: SubtitleCue[];
  private readonly indexes = new Map<SubtitleCue, number>();
  readonly outputExt: string;
  /** Cues shown and counted so far. */
  private readonly shown = new Set<number>();
  /** The resume checkpoint: a cue enters it only once its whole chunk is finished. */
  private readonly checkpoint = new Map<number, string>();
  /** Labels of the connections behind the translations, saved with the checkpoint. */
  private readonly contributors = new Set<string>();
  /** Checkpointed cues the model sent back untranslated, saved with the checkpoint. */
  private readonly untranslated = new Set<number>();
  /** Leftover cues that kept their source text. */
  private readonly keptSource = new Set<number>();
  private review?: SavedReview;
  private resumedLines = 0;
  private translationStartedAt: number | undefined;
  private translationEndedAt: number | undefined;
  // Promise-chain mutex: each save is serialized by chaining onto the previous one.
  // Using a flag is NOT safe — two workers can both read `saving === false` before
  // either sets it to true (both pass the check in the same microtask tick).
  private saveChain = Promise.resolve();

  /** Drops a crashed run's `.part` so the job starts from a clean file, then reads the source. */
  static open(opts: OutputOptions): SubtitleTranslation {
    try {
      fs.rmSync(partialOutputPath(checkedOutputPath(opts)), { force: true });
    } catch {
      // Non-fatal: the first partial save overwrites whatever is there anyway.
    }
    const sourceExt = path.extname(opts.srtPath).slice(1).toLowerCase();
    return new SubtitleTranslation(opts, parseSubtitle(readSubtitleFileText(opts.srtPath), sourceExt), sourceExt);
  }

  private constructor(
    private readonly opts: OutputOptions,
    private readonly parsed: ParsedSubtitle,
    private readonly sourceExt: string,
  ) {
    this.cues = cuesOf(parsed);
    this.cues.forEach((cue, index) => {
      this.indexes.set(cue, index);
    });
    this.outputExt = path.extname(opts.outputPath).slice(1).toLowerCase() || sourceExt;
  }

  get total(): number {
    return this.cues.length;
  }

  /** Starts the current run's translation clock after its context is ready. */
  startTranslation(): void {
    this.translationStartedAt = Date.now();
  }

  finishTranslation(): void {
    this.translationEndedAt = Date.now();
  }

  /** Reads the same cue text and completion membership the workers write. */
  preview(): LiveSubtitlePreview {
    return {
      lines: this.cues.map((cue, index) => {
        const completed = this.shown.has(index);
        return {
          index: index + 1,
          start: normalizeTimeToMs(cue.data?.start),
          end: normalizeTimeToMs(cue.data?.end),
          original: cue.data?.text ?? "",
          translated: completed ? (cue.data?.translatedText ?? "") : "",
          completed,
        };
      }),
      completedLines: this.shown.size,
      resumedLines: this.resumedLines,
      stage: this.translationEndedAt === undefined ? "translating" : "finalizing",
      ...(this.translationStartedAt !== undefined && {
        translationElapsedMs: Math.max(0, (this.translationEndedAt ?? Date.now()) - this.translationStartedAt),
      }),
    };
  }

  indexOf(cue: SubtitleCue): number {
    return this.indexes.get(cue) as number;
  }

  /** The texts the chunks translate; read once the source corrections are done. */
  sources(): CueSources {
    const texts = this.cues.map((cue) => {
      const text = String(cue?.data?.text ?? "");
      return isBlankCueText(text, this.sourceExt) ? "" : text;
    });
    return { texts, flat: texts.map((text) => text.replace(/\n/g, " ").trim()) };
  }

  /** Every cue's text in one field, "" where a cue has none. */
  texts(field: CueField): string[] {
    return this.cues.map((cue) => String(cue?.data?.[field] ?? ""));
  }

  /** Rewrites each cue's text in one field; a cue with no text there is left alone. */
  rewrite(field: CueField, next: (text: string, index: number) => string): void {
    this.cues.forEach((cue, index) => {
      const text = cue?.data?.[field];
      if (cue?.data && typeof text === "string") cue.data[field] = next(text, index);
    });
  }

  /** Counts a connection among the ones behind this file's translations. */
  credit(label: string): void {
    this.contributors.add(label);
  }

  reportProgress(): void {
    this.opts.onProgress?.(this.shown.size, this.total);
  }

  /**
   * Keeps what an earlier run of the same work saved, and returns the chunks
   * still to translate. Only whole chunks are kept. A chunk with any cue missing
   * runs again in full, so its lines come from one answer and progress counts
   * each cue once.
   */
  resume(chunks: SubtitleCue[][], texts: string[]): SubtitleCue[][] {
    const saved = this.opts.resumeKey ? loadCueProgress(this.outputPath(), this.opts.resumeKey) : null;
    const savedCues = saved?.cues ?? new Map<number, string>();
    const isSaved = (block: SubtitleCue[]) => block.every((cue) => savedCues.has(this.indexOf(cue)));
    const kept = chunks.filter(isSaved);
    const savedUntranslated = new Set(saved?.untranslated);
    this.review = saved?.review;
    for (const cue of kept.flat()) {
      const index = this.indexOf(cue);
      const text = texts[index] ? translatedCueText(savedCues.get(index)!, this.outputExt) : (cue.data?.text ?? "");
      // Older checkpoints can contain invalid model output. Let the leftover sweep retry just this cue.
      if (text === null) continue;
      if (cue.data) cue.data.translatedText = text;
      this.shown.add(index);
      this.checkpoint.set(index, text);
      if (savedUntranslated.has(index)) this.untranslated.add(index);
    }
    if (this.checkpoint.size > 0) {
      this.resumedLines = this.checkpoint.size;
      for (const label of saved?.connections ?? []) this.contributors.add(label);
      this.opts.onResumed?.(this.resumedLines, this.total, [...this.contributors]);
      this.reportProgress();
      saveTranslated(partialOutputPath(this.outputPath()), this.parsed, this.outputExt, this.cues);
    }
    return chunks.filter((block) => !isSaved(block));
  }

  /** The chunks holding a cue whose saved translation reads as untranslated. */
  untranslatedChunks(chunks: SubtitleCue[][]): SubtitleCue[][] {
    return chunks.filter((block) => block.some((cue) => this.untranslated.has(this.indexOf(cue))));
  }

  /** Puts a translation in the output, counting the cue the first time it gets one. */
  show(index: number, text: string): boolean {
    const cue = this.cues[index];
    if (!cue?.data) return false;
    cue.data.translatedText = text;
    this.shown.add(index);
    return true;
  }

  /** Shows the translation of a cue whose chunk is finished, and adds it to the resume checkpoint. */
  keep(index: number, text: string, untranslated = false): void {
    if (!this.show(index, text)) return;
    this.checkpoint.set(index, text);
    if (untranslated) this.untranslated.add(index);
    else this.untranslated.delete(index);
  }

  /** Reports progress and saves the partial output; saves are chained so writes never interleave. */
  saveProgress(): void {
    this.reportProgress();
    this.chainSave((outputPath) => {
      saveTranslated(partialOutputPath(outputPath), this.parsed, this.outputExt, this.cues);
      this.saveCheckpoint(outputPath);
    });
  }

  reviewProgress(key: string): ReviewProgress {
    if (this.review?.key !== key) return { done: 0, flags: [] };
    const { done, flags, missed } = this.review;
    return { done, flags, ...(missed && { missed }) };
  }

  saveReview(review: SavedReview): void {
    this.review = review;
    this.chainSave((outputPath) => this.saveCheckpoint(outputPath));
  }

  keepsSource(index: number): boolean {
    return this.keptSource.has(index);
  }

  async applyReviewFixes(fixes: ReadonlyMap<number, string>): Promise<void> {
    await this.flush();
    for (const [index, text] of fixes) {
      const data = this.cues[index]?.data;
      if (data) data.translatedText = text;
      this.keptSource.delete(index);
      this.untranslated.delete(index);
    }
  }

  private chainSave(write: (outputPath: string) => void): void {
    this.saveChain = this.saveChain.then(() => {
      try {
        write(this.outputPath());
      } catch (e) {
        // Best-effort partial save — never throw (the final write at job end is
        // authoritative), but don't swallow silently: surface it for operators.
        logger.warn(
          "translate",
          `Partial save failed for ${partialOutputPath(this.opts.outputPath)}: ${errorMessage(e) || e}`,
        );
      }
    });
  }

  private saveCheckpoint(outputPath: string): void {
    if (!this.opts.resumeKey) return;
    const { checkpoint, contributors, untranslated, review } = this;
    saveCueProgress(outputPath, this.opts.resumeKey, checkpoint, [...contributors], untranslated, review);
  }

  /** Indexes of the cues the chunks left without a translation, though their source has text. */
  leftovers(texts: string[]): number[] {
    return this.cues.flatMap((cue, index) => (texts[index] && !cue.data?.translatedText && cue?.data ? [index] : []));
  }

  /** Gives a leftover cue its text, or its source when every connection declined it, and counts it. */
  completeLeftover(index: number, text: string, how: { keptSource: boolean; untranslated: boolean }): void {
    if (!this.show(index, text)) return;
    if (how.keptSource) this.keptSource.add(index);
    if (how.untranslated) this.untranslated.add(index);
    this.reportProgress();
  }

  report(): TranslationReport {
    return { keptSource: this.keptSource.size, untranslated: this.untranslated.size };
  }

  /** Safety net: a cue every pass missed keeps its source text, so no line drops from the output. */
  fillMissing(): void {
    for (const [index, cue] of this.cues.entries()) {
      if (cue?.data && typeof cue.data.translatedText !== "string") {
        this.show(index, cue.data.text || "");
      }
    }
  }

  /** Resolves once every partial save in flight is written. */
  flush(): Promise<void> {
    return this.saveChain;
  }

  /** Writes the finished subtitle, then drops its `.part` and progress files. */
  publish(signal: AbortSignal): void {
    if (signal.aborted) throw controlledAbortError(signal);
    const outputPath = this.outputPath();
    if (this.opts.keepExistingOutput && fs.existsSync(outputPath)) {
      throw new Error(
        `${path.basename(outputPath)} appeared while this job ran, so it was kept and the translation was not saved. To save it, remove that file and press Retry.`,
      );
    }
    saveTranslated(outputPath, this.parsed, this.outputExt, this.cues, this.sourceExt);
    try {
      removePartialOutput(outputPath);
    } catch (error) {
      logger.warn("translate", `Could not remove partial output for ${outputPath}: ${errorMessage(error) || error}`);
    }
  }

  /** Publishes a file with nothing to translate: every cue keeps its own text. */
  publishAsIs(signal: AbortSignal): void {
    for (const [index, cue] of this.cues.entries()) {
      if (cue.data) this.show(index, cue.data.text ?? "");
    }
    this.finishTranslation();
    this.publish(signal);
    this.opts.onProgress?.(this.total, this.total);
  }

  private outputPath(): string {
    return checkedOutputPath(this.opts);
  }
}
