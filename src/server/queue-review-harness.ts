import { after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import {
  addJob,
  chatCompletion,
  config,
  db,
  moduleFetch,
  queue,
  splitSrt,
  useConnections,
  waitFor,
} from "./queue-split-harness.js";
import { streamable } from "./translator/streaming-chat-fixture.js";
import type { JobPreview, JobsResponse } from "../shared/jobs.js";
import { parseReviewOutcome, type ReviewMode, reviewNowMode } from "../shared/review.js";

const { default: express } = await import("express");
const { registerJobsRoutes } = await import("./routes/jobs.js");

const app = express();
app.use(express.json());
registerJobsRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const { port } = server.address() as AddressInfo;
after(() => {
  server.closeAllConnections();
  server.close();
});

export async function api<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const headers = { "content-type": "application/json" };
    http
      .request({ host: "127.0.0.1", port, path, method, headers }, resolve)
      .on("error", reject)
      .end(body === undefined ? undefined : JSON.stringify(body));
  });
  let text = "";
  for await (const chunk of res) text += chunk;
  return { status: res.statusCode ?? 0, body: JSON.parse(text) as T };
}
export const preview = async (job: number) => (await api<JobPreview>("GET", `/api/jobs/${job}/preview`)).body;
/** Asks for a review in the mode the owner confirmed. */
export const reviewNow = (job: number, mode: unknown = "flag") =>
  api<{ mode?: string; code?: string }>("POST", `/api/jobs/${job}/review`, { mode });

interface Sent {
  index: number;
  source: string;
  translation: string;
}

export interface Llm {
  reviews: Sent[][];
  translated: string[];
  /** The flags to answer with, or a reply to send as it is. */
  answer: (lines: Sent[]) => unknown[] | string;
  stall?: (lines: Sent[]) => boolean;
  /** Holds every review answer until it settles. */
  gate?: Promise<void>;
  down?: boolean;
}

export function useLlm(t: TestContext, answer: Llm["answer"]): Llm {
  const llm: Llm = { reviews: [], translated: [], answer };
  globalThis.fetch = streamable((async (input: string | URL | Request, init?: RequestInit) => {
    if (llm.down)
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("down"), { code: "ECONNREFUSED" }) });
    if (String(input instanceof Request ? input.url : input).endsWith("/models")) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    const system = String(body.messages?.find((m: { role: string }) => m.role === "system")?.content ?? "");
    const user = String(body.messages?.find((m: { role: string }) => m.role === "user")?.content ?? "");
    if (system.includes("meaning errors")) {
      const { lines } = JSON.parse(user.slice(user.lastIndexOf("\n{\n") + 1)) as { lines: Sent[] };
      llm.reviews.push(lines);
      if (llm.stall?.(lines)) {
        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          ),
        );
      }
      await llm.gate;
      const reply = llm.answer(lines);
      return chatCompletion(typeof reply === "string" ? reply : JSON.stringify({ flags: reply }));
    }
    if (system.includes("subtitle content analyst")) return chatCompletion("Summary.");
    const lines = JSON.parse(user.slice(user.lastIndexOf("["))) as string[];
    llm.translated.push(...lines);
    return chatCompletion(JSON.stringify(lines.map((line) => `Z-${line}`)));
  }) as typeof fetch);
  t.after(async () => {
    // A test that failed mid-review must not leave its run to the next one.
    queue.requestStop();
    await waitFor(() => !queue.isQueueRunning(), "the queue to stop");
    globalThis.fetch = moduleFetch;
  });
  return llm;
}

export const NOTE = "Dice dos, no tres.";
export const CORRECTED = "Z-cue 2 corregido";
export const flagLine = (index: number, suggestion = `Z-cue ${index} corregido`) => ({
  index,
  issue: "meaning",
  note: NOTE,
  suggestion,
});
export const flagCue2: Llm["answer"] = (lines) =>
  lines.some((line) => line.index === 2) ? [flagLine(2, CORRECTED)] : [];

/** A job translated with the review off, so it holds no review yet. */
export async function useTranslatedJob(t: TestContext, cues = 3) {
  config.setSetting("review_pass", "off");
  useConnections("single", [
    { id: "a", label: "Serenity", provider: "local", model: "m", endpoint: "http://serenity.test/v1", order: 0 },
  ]);
  const job = addJob({ srtExists: false, outputExists: false });
  const { srt_path: srtPath, output_path: outputPath } = db.getJob(job)!;
  fs.writeFileSync(srtPath, splitSrt(cues), "utf8");
  t.after(() => {
    config.setSetting("review_pass", "off");
    db.deleteJob(job);
  });
  await queue.processQueue();
  assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  return { job, outputPath };
}

export async function reviewed(job: number, mode: ReviewMode = "off") {
  config.setSetting("review_pass", mode);
  const response = await reviewNow(job, reviewNowMode(mode));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  await waitFor(() => db.getJob(job)?.requested_review === null && !queue.isQueueRunning(), "the review to finish");
  return response.body;
}

export const usageKinds = (job: number) =>
  (db.default.prepare("SELECT kind FROM llm_usage WHERE job_id = ?").all(job) as { kind: string }[]).map((r) => r.kind);
export const outcome = (job: number) => parseReviewOutcome(db.getJob(job)?.review_pass);

export const listed = async (job: number) =>
  (await api<JobsResponse>("GET", "/api/jobs")).body.jobs.find((row) => row.id === job);
export const flagRows = (job: number) =>
  db.default
    .prepare("SELECT cue_index, dismissed FROM job_review_flags WHERE job_id = ? ORDER BY cue_index")
    .all(job) as { cue_index: number; dismissed: number }[];
