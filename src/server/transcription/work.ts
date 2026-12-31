import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { scanFolder, MEDIA_DIR } from "../scanner.js";
import { scanStartsQueue } from "../library-scan.js";
import { markTranscript } from "../transcript-marks.js";
import { runQueueSafely } from "../queue.js";
import { getAllSettings } from "../config.js";
import { assertMediaPathAllowed, type TranscriptionOutputFormat } from "../transcription-client.js";
import { runTranscriptionAttempt, transcriptionMaxConcurrent } from "./runtime.js";
import { asWhisperOutage, BACKEND_LOSS_LIMIT, whisperWait } from "./backend-wait.js";
import { DependencyUnavailableError } from "../dependency-unavailable.js";
import type { DependencyWait, Waiter } from "../dependency-wait.js";
import { broadcast } from "../sse.js";
import { errorMessage, isScanOutdated, ScanOutdatedError } from "../errors.js";
import { logger } from "../logger.js";
import { unfinishedVideos, videoMtime } from "../transcription-history.js";
import { createWorkPlan, planProvider, workOverrides, type WorkPlan } from "./work-plan.js";
import { readWorkArtifact, transcriptNote } from "./work-artifacts.js";
import { embeddedVideoIdentity } from "../embedded-subtitles.js";
import { assertSubtitleIntakeStillMissing } from "../subtitle-intake.js";
import type { LiveTranscriptionSegment, TranscriptionTimings } from "../../shared/transcription.js";
import type { TranscribeAgainOutcome } from "../../shared/transcribe-again.js";
import {
  finishReplacement,
  holdsWrittenTranscript,
  mayOverwrite,
  replacementOf,
  type WrittenTranscript,
} from "./again-finish.js";

export type WorkStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export interface WorkInput {
  kind: "file";
  input: string;
  request: Record<string, unknown>;
}
export interface WorkItem extends WorkInput {
  id: string;
  status: WorkStatus;
  batchId: string;
  createdAt: string;
  updatedAt: string;
  progress: number;
  error?: string;
  outputPath?: string;
  outputFormat?: string;
  provider?: WorkPlan["provider"];
  model?: string;
  plan?: WorkPlan;
  artifactReady?: boolean;
  noteReady?: boolean;
  timingsMs?: TranscriptionTimings;
  /** Runs in a row that lost the backend after reaching it, so a file that brings the backend down fails instead of waiting without end. */
  backendLosses?: number;
  checkpointHit?: boolean;
  uploadedBytes?: number;
  audioOnlyUploaded?: boolean;
  replaced?: TranscribeAgainOutcome;
  /** What the run is about to publish, so a restart can recognize the file before artifactReady is saved. */
  written?: WrittenTranscript;
}

interface Submission {
  key: string;
  digest: string;
}
interface SubmissionReceipt extends Submission {
  ids: string[];
}
export class WorkConflict extends Error {}
type WorkResult = Partial<WorkItem> & { note?: string };
interface WorkState {
  items: WorkItem[];
  receipts: SubmissionReceipt[];
}

function executionPlan(plan: WorkPlan) {
  return {
    provider: planProvider(plan),
    effective: plan.effective,
    exportNote: plan.exportNote,
    audioOnlyUpload: plan.audioOnlyUpload,
    correctionRules: plan.settings.correction_rule_sets,
  };
}

function canReuseWork(existing: WorkItem, input: WorkInput, plan: WorkPlan | undefined): boolean {
  if (!existing.plan || !plan) {
    // Legacy entries run the stored request with live defaults. They cannot
    // satisfy features that require a frozen plan.
    return !existing.plan && !plan?.exportNote && isDeepStrictEqual(existing.request, input.request);
  }
  if (!isDeepStrictEqual(executionPlan(existing.plan), executionPlan(plan))) return false;
  return (
    (existing.request.overwrite === true) === (input.request.overwrite === true) &&
    existing.request.videoRevision === input.request.videoRevision &&
    existing.request.subtitleIntakeRevision === input.request.subtitleIntakeRevision
  );
}

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_COMPLETED = 500;
const PROGRESS_WRITE_MS = 5000;

/**
 * The saved work. An unreadable file is set aside rather than deleted, so a
 * bad file costs its queue but never the server's start.
 */
function readState(file: string): WorkState {
  if (!fs.existsSync(file)) return { items: [], receipts: [] };
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Array.isArray(value)) return { items: value as WorkItem[], receipts: [] };
    if (value?.version === 2 && Array.isArray(value.items) && Array.isArray(value.receipts)) return value;
  } catch {
    // Unparseable: set aside below.
  }
  const aside = `${file}.unreadable-${Date.now()}`;
  fs.renameSync(file, aside);
  logger.error("system", `Transcription work file was unreadable; moved it to ${aside} and started empty`);
  return { items: [], receipts: [] };
}

/** Synchronous atomic persistence: a submission is on disk before its ID is returned. */
export class WorkStore {
  private items: WorkItem[];
  private receipts: SubmissionReceipt[];
  private progressWrites = new Map<string, number>();
  constructor(
    private readonly file: string,
    private readonly plan?: (item: WorkInput) => WorkPlan,
  ) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const saved = readState(file);
    // URL transcription is gone; its saved work has nothing left to run or download.
    this.items = saved.items.filter((item) => item.kind === "file");
    this.receipts = saved.receipts;
    this.prune();
  }
  list(): WorkItem[] {
    this.prune();
    return this.items.map((item) => ({ ...item, request: { ...item.request } }));
  }
  get(id: string): WorkItem | undefined {
    return this.list().find((entry) => entry.id === id);
  }
  private notePath(id: string): string {
    return path.join(`${this.file}.outputs`, `${id}.md`);
  }
  getNote(id: string): string | undefined {
    if (!this.items.find((item) => item.id === id)?.noteReady) return undefined;
    const file = this.notePath(id);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
  }
  private saveNote(id: string, content: string): void {
    const output = this.notePath(id);
    fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
    const tmp = `${output}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, output);
  }
  private prune(): void {
    const now = Date.now();
    const retained = (item: WorkItem) => ["queued", "running"].includes(item.status);
    const completed = this.items.filter((item) => !retained(item));
    const newest = new Set(completed.slice(-MAX_COMPLETED).map((item) => item.id));
    const removed = this.items.filter(
      (item) => !retained(item) && (now - Date.parse(item.updatedAt) > RETENTION_MS || !newest.has(item.id)),
    );
    if (!removed.length) return;
    const ids = new Set(removed.map((item) => item.id));
    this.items = this.items.filter((item) => !ids.has(item.id));
    this.receipts = this.receipts.filter((receipt) => receipt.ids.some((id) => !ids.has(id)));
    this.persist();
    for (const item of removed) {
      fs.rmSync(this.notePath(item.id), { force: true });
      this.progressWrites.delete(item.id);
    }
  }
  private persist(): void {
    const tmp = `${this.file}.${process.pid}.tmp`;
    const state = this.receipts.length ? { version: 2, items: this.items, receipts: this.receipts } : this.items;
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  enqueue(inputs: WorkInput[], submission?: Submission): WorkItem[] {
    this.prune();
    const prior = submission && this.receipts.find((entry) => entry.key === submission.key);
    if (prior) {
      if (prior.digest !== submission.digest) throw new WorkConflict("Idempotency key was used for different work");
      const found = prior.ids.map((id) => this.items.find((item) => item.id === id));
      if (found.some((item) => !item)) throw new WorkConflict("The previous submission has expired");
      return found.map((item) => ({ ...item! }));
    }
    // Resolve all new inputs before mutating the queue, so a bad plan cannot
    // leave an earlier entry queued in memory without a receipt on disk.
    const prepared = inputs.map((input) => ({ input, plan: this.plan?.(input) }));
    const batchId = crypto.randomUUID();
    const now = new Date().toISOString();
    const created: WorkItem[] = [];
    const staged: WorkItem[] = [];
    const active = new Map<string, WorkItem>();
    for (const item of this.items) {
      const key = `${item.kind}:${item.input}`;
      if (["queued", "running"].includes(item.status) && !active.has(key)) active.set(key, item);
    }
    const initialLength = this.items.length;
    for (const { input, plan } of prepared) {
      const key = `${input.kind}:${input.input}`;
      const existing = active.get(key);
      if (existing) {
        if (!canReuseWork(existing, input, plan)) {
          throw new WorkConflict("This input already has active transcription work with a different plan");
        }
        created.push(existing);
        continue;
      }
      const item: WorkItem = {
        ...input,
        id: crypto.randomUUID(),
        batchId,
        status: "queued",
        createdAt: now,
        updatedAt: now,
        progress: 0,
        ...(plan && { plan }),
      };
      active.set(key, item);
      staged.push(item);
      created.push(item);
    }
    for (const item of staged) this.items.push(item);
    if (submission) this.receipts.push({ ...submission, ids: created.map((item) => item.id) });
    if (this.items.length !== initialLength || submission) {
      try {
        this.persist();
      } catch (error) {
        this.items.length = initialLength;
        if (submission) this.receipts.pop();
        throw error;
      }
    }
    for (const item of staged) broadcast("transcription:work", { id: item.id, input: item.input, status: item.status });
    return created.map((item) => ({ ...item }));
  }
  update(id: string, patch: WorkResult): WorkItem | undefined {
    const item = this.items.find((entry) => entry.id === id);
    if (!item) return undefined;
    const now = Date.now();
    if (patch.note !== undefined) this.saveNote(id, patch.note);
    const { note: _note, ...metadata } = patch;
    if (patch.note !== undefined) metadata.noteReady = true;
    const updated = { ...item, ...metadata, updatedAt: new Date(now).toISOString() };
    const index = this.items.indexOf(item);
    this.items[index] = updated;
    const progressOnly = Object.keys(metadata).length === 1 && metadata.progress !== undefined;
    const shouldPersist = !progressOnly || now - (this.progressWrites.get(id) ?? 0) >= PROGRESS_WRITE_MS;
    if (shouldPersist) {
      try {
        this.persist();
        this.progressWrites.set(id, now);
      } catch (error) {
        this.items[index] = item;
        throw error;
      }
    }
    if (shouldPersist) broadcast("transcription:work", workEvent(updated));
    if (!["queued", "running"].includes(updated.status)) this.prune();
    return { ...updated };
  }
  recover(): number {
    let count = 0;
    for (const item of this.items)
      if (item.status === "running") {
        item.status = "queued";
        item.progress = 0;
        count++;
      }
    if (count) this.persist();
    return count;
  }
}

function workEvent({ id, input, status, error, replaced, request }: WorkItem) {
  if (!request.replace) return { id, input, status };
  return { id, input, status, replacing: true, ...(error && { error }), ...(replaced && { replaced }) };
}

const replacementWritten = (item: WorkItem) => item.artifactReady === true && item.request.replace !== undefined;

/** A run of one item: the file, the controller that cancels it, and whether any other item ran beside it. */
interface Run {
  input: string;
  controller: AbortController;
  alone: boolean;
  // Kept out of WorkStore so provisional speech never enters queue files or retries.
  liveSegment?: LiveTranscriptionSegment;
}

export class WorkRunner {
  /** The items running now, by item id. */
  private readonly running = new Map<string, Run>();
  /** After a backend loss no one file can be blamed for, items run one at a time until one succeeds. */
  private serial = false;
  /** The concurrency limit as the last fill read it. */
  private limit = 0;
  private readonly runs = new Set<Promise<void>>();
  private cancelled = new Set<string>();
  private readonly waiter: Waiter = {
    engine: "transcription",
    hasWork: () => this.store.list().some((item) => item.status === "queued"),
    resume: () => this.start(),
  };
  constructor(
    readonly store: WorkStore,
    private readonly execute: (
      item: WorkItem,
      onProgress: (pct: number) => void,
      signal: AbortSignal,
      onWrite: (written: WrittenTranscript) => void,
      onSegment: (segment: LiveTranscriptionSegment) => void,
    ) => Promise<WorkResult> = executeWork,
    private readonly backendWait: DependencyWait = whisperWait,
  ) {}
  liveSegment(id: string) {
    return this.running.get(id)?.liveSegment;
  }
  /** Takes queued work. While other work waits for the backend this work joins the wait, and a start asks the backend at once. */
  start(): void {
    if (this.backendWait.isWaiting() && this.waiter.hasWork()) {
      this.backendWait.join(this.waiter);
      void this.backendWait.askNow();
      return;
    }
    this.fill();
  }
  /** Resolves once no item runs. */
  async idle(): Promise<void> {
    while (this.runs.size) await Promise.all(this.runs);
  }
  /**
   * Starts queued items, oldest first, until the concurrency limit runs,
   * or one in serial mode. Each run still takes one of the runtime's shared
   * slots for its backend call, so YouTube runs and this work together stay
   * within the limit. A file whose cancelled run still winds down waits for it.
   */
  private fill(): void {
    this.limit = transcriptionMaxConcurrent();
    while (this.running.size < (this.serial ? 1 : this.limit) && !this.backendWait.isWaiting()) {
      const busy = new Set([...this.running.values()].map((run) => run.input));
      const item = this.store.list().find((entry) => entry.status === "queued" && !busy.has(entry.input));
      if (!item) return;
      try {
        this.store.update(item.id, { status: "running" });
      } catch (error) {
        logger.error("system", `Transcription work stopped: ${errorMessage(error) || error}`);
        return;
      }
      for (const other of this.running.values()) other.alone = false;
      const entry: Run = { input: item.input, controller: new AbortController(), alone: this.running.size === 0 };
      this.running.set(item.id, entry);
      const run = this.run(item, entry)
        .catch((error) => logger.error("system", `Transcription work stopped: ${errorMessage(error) || error}`))
        .finally(() => {
          this.running.delete(item.id);
          this.cancelled.delete(item.id);
          this.runs.delete(run);
          if (!this.backendWait.isWaiting("transcription")) this.start();
        });
      this.runs.add(run);
    }
  }
  private async run(item: WorkItem, entry: Run): Promise<void> {
    const { controller } = entry;
    // Read before the run: a video replaced while it runs is not the one that failed.
    const videoTime = videoMtime(item.input);
    const onProgress = (pct: number) => {
      this.store.update(item.id, { progress: pct });
      // Settings changes have no hook, so a changed limit takes effect at the next progress report.
      if (transcriptionMaxConcurrent() !== this.limit) this.fill();
    };
    try {
      const onWrite = (written: WrittenTranscript) => void this.store.update(item.id, { written });
      const result = await this.execute(item, onProgress, controller.signal, onWrite, (segment) => {
        if (controller.signal.aborted) return;
        entry.liveSegment = segment;
        broadcast("transcription:progress", { id: item.id, path: item.input, segment });
      });
      const cancelled = this.cancelled.has(item.id);
      this.store.update(
        item.id,
        cancelled
          ? { status: "cancelled" }
          : { ...result, status: result.status ?? "succeeded", progress: 100, backendLosses: 0 },
      );
      if (!cancelled) {
        this.serial = false;
        unfinishedVideos.clear(item.input);
      }
      // The backend just finished a run, so work it turned away as busy need not sit out the backoff.
      if (this.backendWait.isWaiting("transcription")) void this.backendWait.askNow();
    } catch (error) {
      const failure = this.waitForBackend(item, error, entry);
      if (failure === "waits") return;
      const cancelled = controller.signal.aborted;
      if (!cancelled && !isScanOutdated(error)) unfinishedVideos.mark(item.input, videoTime);
      this.store.update(item.id, { status: cancelled ? "cancelled" : "failed", error: failure });
    }
  }

  /**
   * Puts the item back in the queue and joins the wait for the backend when
   * `error` says the backend is away. Otherwise returns the error to record:
   * the item's own, or the backend lost BACKEND_LOSS_LIMIT times while it ran alone.
   */
  private waitForBackend(item: WorkItem, error: unknown, run: Run): "waits" | string {
    const message = errorMessage(error) || String(error);
    const outage = run.controller.signal.aborted || this.cancelled.has(item.id) ? null : asWhisperOutage(error);
    if (!outage) return message;
    // The check before the run throws the outage itself; one from the run comes wrapped in the attempt's error.
    // A backend busy with another run lost nothing of this file's.
    const lost = !(error instanceof DependencyUnavailableError) && outage.waitCause !== "busy";
    // A loss with other files running cannot say which one brought the backend down, so it counts
    // against none, and items run alone until one succeeds so that the next loss can.
    if (lost && !run.alone) this.serial = true;
    const losses = (item.backendLosses ?? 0) + (lost && run.alone ? 1 : 0);
    if (losses >= BACKEND_LOSS_LIMIT)
      return `The Whisper backend went away ${BACKEND_LOSS_LIMIT} times while transcribing this file: ${message}`;
    this.store.update(item.id, { status: "queued", progress: 0, backendLosses: losses });
    this.backendWait.enter(this.waiter, outage);
    return "waits";
  }
  cancel(id: string): boolean {
    const item = this.store.get(id);
    if (!item || !["queued", "running"].includes(item.status)) return false;
    if (replacementWritten(item)) return false;
    if (item.status === "running") this.cancelled.add(id);
    this.store.update(id, { status: "cancelled" });
    unfinishedVideos.mark(item.input);
    this.running.get(id)?.controller.abort();
    if (!this.waiter.hasWork()) this.backendWait.leave("transcription");
    return true;
  }
  cancelInput(input: string): number {
    return this.store.list().filter((item) => item.input === input && this.cancel(item.id)).length;
  }
  cancelAll(): number {
    return this.store.list().filter((item) => this.cancel(item.id)).length;
  }
}

async function executeWork(
  item: WorkItem,
  onProgress: (pct: number) => void,
  signal: AbortSignal,
  onWrite: (written: WrittenTranscript) => void,
  onSegment: (segment: LiveTranscriptionSegment) => void,
): Promise<WorkResult> {
  assertMediaPathAllowed(item.input, MEDIA_DIR);
  const request = item.request;
  const replacement = replacementOf(request);
  const workAfterWrite = item.plan?.exportNote || replacement || request.postAction === "transcribe_and_translate";
  if (item.artifactReady && item.outputPath) return finishFileWork(item, signal);
  // A crash between publishing the file and recording the next step must not
  // repeat recognition or create a second transcript under the fallback name.
  if (!replacement && item.written && fs.existsSync(item.written.path)) {
    const { path: outputPath, sha256 } = item.written;
    assertMediaPathAllowed(outputPath, MEDIA_DIR);
    if (!holdsWrittenTranscript(outputPath, item.written))
      throw new Error(`${path.basename(outputPath)} changed. Check the file before trying again.`);
    markTranscript(sha256, "transcribed");
    return { outputPath, artifactReady: true, status: "queued" };
  }
  if (
    typeof request.videoRevision === "string" &&
    (await embeddedVideoIdentity(item.input)).revision !== request.videoRevision
  ) {
    throw new ScanOutdatedError("The video changed after the automatic scan.");
  }
  if (typeof request.subtitleIntakeRevision === "string") {
    await assertSubtitleIntakeStillMissing(item.input, request.subtitleIntakeRevision);
  }
  const settings = getAllSettings();
  if (item.plan) settings.correction_rule_sets = item.plan.settings.correction_rule_sets;
  const { outputPath, provider, model, timingsMs, checkpointHit, uploadedBytes, audioOnlyUploaded } =
    await runTranscriptionAttempt({
      videoPath: item.input,
      postAction:
        item.plan?.effective.post_action ??
        (request.postAction === "transcribe_and_translate" ? "transcribe_and_translate" : "transcribe_only"),
      outputFormat:
        item.plan?.effective.output_format ?? (request.outputFormat as TranscriptionOutputFormat | undefined),
      overrides: workOverrides(request, item.plan),
      settings,
      signal,
      overwrite: request.overwrite === true,
      replaces: replacement && ((named) => mayOverwrite(replacement, named, item.written)),
      onWrite: workAfterWrite ? onWrite : undefined,
      subtitleIntakeRevision:
        typeof request.subtitleIntakeRevision === "string" ? request.subtitleIntakeRevision : undefined,
      onProgress,
      onSegment,
    });
  return {
    outputPath,
    provider,
    model,
    timingsMs,
    checkpointHit,
    uploadedBytes,
    audioOnlyUploaded,
    ...(workAfterWrite && { artifactReady: true, status: "queued" as const }),
  };
}

async function finishFileWork(item: WorkItem, signal: AbortSignal): Promise<WorkResult> {
  signal.throwIfAborted();
  const outputPath = item.outputPath!;
  const replacement = replacementOf(item.request);
  const translate = item.request.postAction === "transcribe_and_translate";
  if (item.plan?.exportNote && !item.noteReady) {
    const { content, ext } = readWorkArtifact(outputPath);
    const note = transcriptNote(path.parse(item.input).name, content, ext);
    // Persist the note before handing off to translation, which may clean the transcript.
    return { outputFormat: ext, note, status: translate || replacement ? "queued" : "succeeded" };
  }
  // Replacements already handle the folder's translation policy.
  if (replacement) return { replaced: await finishReplacement(item.input, outputPath, replacement) };
  if (translate) {
    // The scanner reuses existing jobs if we restarted after its commit.
    const result = await scanFolder(true, { translate: { video: item.input, transcript: outputPath }, signal });
    if (result.newJobs > 0 && scanStartsQueue.enabled) setTimeout(() => runQueueSafely(), 100);
  }
  return {};
}

export const transcriptionWork = new WorkRunner(
  new WorkStore(path.join(process.env.DATA_DIR || "./data", "transcription-work.json"), createWorkPlan),
);
