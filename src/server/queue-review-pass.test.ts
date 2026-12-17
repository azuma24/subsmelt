import { after, test, type TestContext } from "node:test";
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
  srtCueTexts,
  useConnections,
  waitFor,
} from "./queue-split-harness.js";
import { streamable } from "./translator/streaming-chat-fixture.js";
import { REVIEW_BATCH_CUES, REVIEW_RETRIES } from "./translator/review-pass.js";
import type { JobPreview } from "../shared/jobs.js";
import { parseReviewOutcome, type ReviewMode } from "../shared/review.js";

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

async function api<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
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
const preview = async (job: number) => (await api<JobPreview>("GET", `/api/jobs/${job}/preview`)).body;

interface Sent {
  index: number;
  source: string;
  translation: string;
}

interface Llm {
  reviews: Sent[][];
  translated: string[];
  answer: (lines: Sent[]) => unknown[] | string;
  stall?: (lines: Sent[]) => boolean;
  down?: boolean;
  /** The model's context window: LM Studio's probe reports it when `probed`, and a review request beyond it is refused. */
  window?: number;
  probed?: boolean;
  overflows: number;
  reviewTokens: number[];
}

const unreachable = () =>
  new TypeError("fetch failed", { cause: Object.assign(new Error("connect ENETUNREACH"), { code: "ENETUNREACH" }) });

function stall(init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), {
      once: true,
    });
  });
}

function useLlm(t: TestContext, answer: Llm["answer"]): Llm {
  const llm: Llm = { reviews: [], translated: [], answer, overflows: 0, reviewTokens: [] };
  globalThis.fetch = streamable((async (input: string | URL | Request, init?: RequestInit) => {
    if (llm.down) throw unreachable();
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/models")) {
      const loaded = llm.probed ? [{ id: "m", loaded_context_length: llm.window }] : [];
      return new Response(JSON.stringify({ data: loaded }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    const system = String(body.messages?.find((m: { role: string }) => m.role === "system")?.content ?? "");
    const user = String(body.messages?.find((m: { role: string }) => m.role === "user")?.content ?? "");
    if (system.includes("meaning errors")) {
      const tokens =
        Math.ceil((system.length + user.length) / 4) + Number(body.max_tokens ?? body.max_completion_tokens ?? 0);
      llm.reviewTokens.push(tokens);
      if (llm.window && tokens > llm.window) {
        llm.overflows++;
        return tooLong(llm.window);
      }
      const { lines } = JSON.parse(user.slice(user.lastIndexOf("\n{\n") + 1)) as { lines: Sent[] };
      llm.reviews.push(lines);
      if (llm.stall?.(lines)) return stall(init);
      const reply = llm.answer(lines);
      return chatCompletion(typeof reply === "string" ? reply : JSON.stringify({ flags: reply }));
    }
    if (system.includes("subtitle content analyst")) return chatCompletion("Summary.");
    const lines = JSON.parse(user.slice(user.lastIndexOf("["))) as string[];
    llm.translated.push(...lines);
    return chatCompletion(JSON.stringify(lines.map((line) => `Z-${line}`)));
  }) as typeof fetch);
  t.after(() => {
    globalThis.fetch = moduleFetch;
  });
  return llm;
}

function tooLong(window: number): Response {
  const error = {
    message: `This model's maximum context length is ${window} tokens. Please reduce the length of the messages.`,
    code: "context_length_exceeded",
  };
  return new Response(JSON.stringify({ error }), { status: 400, headers: { "content-type": "application/json" } });
}

const NOTE = "Dice dos, no tres.";
const CORRECTED = "Z-cue 2 corregido";
const flagCue2: Llm["answer"] = (lines) =>
  lines.some((line) => line.index === 2) ? [{ index: 2, issue: "meaning", note: NOTE, suggestion: CORRECTED }] : [];

function useJob(t: TestContext, mode: ReviewMode, cues = 3) {
  config.setSetting("review_pass", mode);
  useConnections("single", [
    { id: "a", label: "Serenity", provider: "local", model: "m", endpoint: "http://serenity.test/v1", order: 0 },
  ]);
  const job = addJob({ srtExists: false, outputExists: false });
  const { srt_path: srtPath, output_path: outputPath } = db.getJob(job)!;
  const uniqueLine = `cue 3 of job ${job}`;
  const source = splitSrt(cues).replace("cue 3\n", `${uniqueLine}\n`);
  fs.writeFileSync(srtPath, source, "utf8");
  t.after(() => {
    config.setSetting("review_pass", "off");
    db.deleteJob(job);
  });
  const translation = srtCueTexts(source).map((text) => `Z-${text}`);
  return { job, outputPath, uniqueLine, source, translation, srtName: srtPath.split("/").pop() };
}

const status = (job: number) => db.getJob(job)?.status;
const failure = (job: number) => db.getJob(job)?.error ?? "";
const outputCues = (outputPath: string) => srtCueTexts(fs.readFileSync(outputPath, "utf8"));
const cueHeaders = (srt: string) =>
  srt
    .trim()
    .split(/\n\n+/)
    .map((block) => block.split("\n").slice(0, 2).join("\n"));
const outcome = (job: number) => parseReviewOutcome(db.getJob(job)?.review_pass);
const flagRows = (job: number) =>
  (db.default.prepare("SELECT COUNT(*) AS n FROM job_review_flags WHERE job_id = ?").get(job) as { n: number }).n;
const usageKinds = (job: number) =>
  (db.default.prepare("SELECT kind FROM llm_usage WHERE job_id = ?").all(job) as { kind: string }[]).map((r) => r.kind);
const logMessages = (job: number) =>
  (db.default.prepare("SELECT message FROM logs WHERE job_id = ?").all(job) as { message: string }[]).map(
    (r) => r.message,
  );

test("with the review off, no review is asked for and the preview carries no review", async (t) => {
  const llm = useLlm(t, flagCue2);
  const { job, outputPath, translation } = useJob(t, "off");

  await queue.processQueue();

  assert.equal(status(job), "done", failure(job));
  assert.deepEqual(outputCues(outputPath), translation);
  assert.deepEqual(llm.reviews, []);
  assert.equal("review" in (await preview(job)), false);
  assert.equal(usageKinds(job).includes("review"), false);
});

test("flag mode flags a meaning error and publishes the very bytes the job writes with the review off", async (t) => {
  const llm = useLlm(t, flagCue2);
  const { job, outputPath, srtName } = useJob(t, "off");
  await queue.processQueue();
  const unreviewed = fs.readFileSync(outputPath);

  config.setSetting("review_pass", "flag");
  assert.equal(queue.forceJobFromScratch(job), 1);
  await queue.processQueue();

  assert.equal(status(job), "done", failure(job));
  assert.deepEqual(fs.readFileSync(outputPath), unreviewed);
  assert.equal(llm.reviews.length, 1);
  assert.deepEqual((await preview(job)).review, {
    outcome: { status: "reviewed", mode: "flag" },
    flags: [
      {
        index: 2,
        issue: "meaning",
        note: NOTE,
        suggestion: CORRECTED,
        translation: "Z-cue 2",
        applied: false,
        dismissed: false,
      },
    ],
  });
  assert.deepEqual(
    usageKinds(job).filter((kind) => kind === "review"),
    ["review"],
  );
  assert.ok(logMessages(job).includes(`Review flagged 1 line(s) in ${srtName}`));
});

test("fix mode writes the suggestion and marks its flag applied, with every timing and the cue count unchanged", async (t) => {
  useLlm(t, flagCue2);
  const { job, outputPath, source, uniqueLine, srtName } = useJob(t, "fix");

  await queue.processQueue();

  assert.equal(status(job), "done", failure(job));
  const output = fs.readFileSync(outputPath, "utf8");
  assert.deepEqual(srtCueTexts(output), ["Z-cue 1", CORRECTED, `Z-${uniqueLine}`]);
  assert.deepEqual(cueHeaders(output), cueHeaders(source));
  assert.deepEqual((await preview(job)).review?.flags, [
    {
      index: 2,
      issue: "meaning",
      note: NOTE,
      suggestion: CORRECTED,
      translation: "Z-cue 2",
      applied: true,
      dismissed: false,
    },
  ]);
  assert.ok(logMessages(job).includes(`Review flagged 1 line(s) in ${srtName}, 1 corrected`));
});

test("fix mode keeps a line whose suggestion moves a line break, is blank, is the source left untranslated or repeats the line, and keeps those flags without a suggestion", async (t) => {
  let source = "";
  useLlm(t, () => [
    { index: 1, issue: "meaning", note: "Partida.", suggestion: "Z-cue\n1 corregido" },
    { index: 2, issue: "omission", note: "Falta algo.", suggestion: "   " },
    { index: 3, issue: "untranslated", note: "Sigue en inglés.", suggestion: source },
    { index: 4, issue: "other", note: "Repetida.", suggestion: " Z-cue 4 " },
  ]);
  const { job, outputPath, uniqueLine, translation } = useJob(t, "fix", 4);
  source = uniqueLine;

  await queue.processQueue();

  assert.equal(status(job), "done", failure(job));
  assert.deepEqual(outputCues(outputPath), translation);
  const flags = (await preview(job)).review?.flags ?? [];
  assert.deepEqual(
    flags.map((flag) => [flag.index, flag.suggestion, flag.applied]),
    [
      [1, undefined, false],
      [2, undefined, false],
      [3, undefined, false],
      [4, undefined, false],
    ],
  );
});

test("flag mode offers no suggestion that would add a cue or a blank line, and the flag keeps its note", async (t) => {
  useLlm(t, () => [
    { index: 1, issue: "meaning", note: "Mal.", suggestion: "Z-cue 1\n00:00:09,000 --> 00:00:10,000\ninyectado" },
    { index: 2, issue: "meaning", note: NOTE, suggestion: "Z-cue 2\n\ncorregido" },
  ]);
  const { job, outputPath, translation } = useJob(t, "flag");

  await queue.processQueue();

  assert.equal(status(job), "done", failure(job));
  assert.deepEqual(outputCues(outputPath), translation);
  assert.deepEqual(
    (await preview(job)).review?.flags.map((flag) => [flag.index, flag.note, flag.suggestion]),
    [
      [1, "Mal.", undefined],
      [2, NOTE, undefined],
    ],
  );
});

test("a reply that is no flag list is asked for again, entries outside the batch or malformed are dropped, and the job is done", async (t) => {
  let replies = 0;
  const llm = useLlm(t, (lines) =>
    ++replies === 1
      ? "Everything reads well to me."
      : [
          { index: 9, issue: "meaning", note: "Out of the file." },
          ...(flagCue2(lines) as object[]),
          { index: 1, issue: "style", note: "Not an issue." },
          "cue 3 is wrong",
        ],
  );
  const { job, outputPath, translation, srtName } = useJob(t, "flag");

  await queue.processQueue();

  assert.equal(status(job), "done", failure(job));
  assert.equal(llm.reviews.length, 2);
  assert.deepEqual(outputCues(outputPath), translation);
  assert.deepEqual(
    (await preview(job)).review?.flags.map((flag) => flag.index),
    [2],
  );
  assert.equal(usageKinds(job).filter((kind) => kind === "review").length, 2);
  assert.ok(logMessages(job).includes(`Review flagged 1 line(s) in ${srtName} (3 reply entries dropped)`));
});

test("a review that never gets a usable answer leaves the translation as it is and reports no answer", async (t) => {
  const llm = useLlm(t, () => "I am not able to review subtitles.");
  const { job, outputPath, translation, srtName } = useJob(t, "fix");

  await queue.processQueue();

  assert.equal(status(job), "done", failure(job));
  assert.equal(llm.reviews.length, 1 + REVIEW_RETRIES);
  assert.deepEqual(outputCues(outputPath), translation);
  assert.deepEqual((await preview(job)).review, { outcome: { status: "skipped", reason: "no_answer" }, flags: [] });
  assert.ok(
    logMessages(job).includes(
      `Review skipped for ${srtName}: the LLM gave no usable answer, so the translation stays as it is`,
    ),
  );
});

const TICK_MS = 1_000;
const MINUTE_MS = 60_000;

async function advance(t: TestContext, ms: number, done: () => boolean) {
  for (let elapsed = 0; elapsed < ms && !done(); elapsed += TICK_MS) {
    t.mock.timers.tick(TICK_MS);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function runThrough(t: TestContext) {
  t.after(() => queue.requestStop());
  const run = queue.processQueue();
  let settled = false;
  void run.finally(() => {
    settled = true;
  });
  await advance(t, 30 * MINUTE_MS, () => settled);
  assert.ok(settled, "the queue run ended without waiting for a connection");
}

test("when every connection goes down during the review, the translation is published, the job ends done, and the review says the LLM could not be reached", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const llm = useLlm(t, () => {
    llm.down = true;
    return "One moment.";
  });
  const { job, outputPath, translation, srtName } = useJob(t, "fix");

  await runThrough(t);

  assert.equal(status(job), "done", failure(job));
  assert.deepEqual(outputCues(outputPath), translation);
  assert.equal(fs.existsSync(`${outputPath}.part`), false);
  assert.deepEqual(outcome(job), { status: "skipped", reason: "unreachable" });
  assert.ok(
    logMessages(job).includes(
      `Review skipped for ${srtName}: the LLM could not be reached, so the translation stays as it is`,
    ),
  );
});

test("an outage during the review never counts toward the connection-loss limit: three runs in a row end done", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const llm = useLlm(t, () => {
    llm.down = true;
    return "One moment.";
  });
  const { job, outputPath, translation } = useJob(t, "flag");

  for (let run = 0; run < 3; run++) {
    llm.down = false;
    if (run > 0) assert.equal(queue.forceJobFromScratch(job), 1);
    await runThrough(t);
    assert.equal(status(job), "done", `run ${run + 1}: ${failure(job)}`);
  }
  assert.deepEqual(outputCues(outputPath), translation);
});

test("a part of the file the review gets no answer for is left out, and the parts that answered are kept and fixed", async (t) => {
  const firstBatch = (lines: Sent[]) => lines[0].index === 1;
  useLlm(t, (lines) => (firstBatch(lines) ? flagCue2(lines) : "I am not sure."));
  const cues = REVIEW_BATCH_CUES + 2;
  const { job, outputPath, srtName } = useJob(t, "fix", cues);

  await queue.processQueue();

  assert.equal(status(job), "done", failure(job));
  assert.equal(outputCues(outputPath)[1], CORRECTED);
  assert.deepEqual(outcome(job), {
    status: "reviewed",
    mode: "fix",
    gap: { lines: 2, of: cues, reason: "no_answer" },
  });
  assert.ok(
    logMessages(job).includes(
      `Review flagged 1 line(s) in ${srtName}, 1 corrected; 2 of ${cues} lines could not be reviewed: the LLM gave no usable answer`,
    ),
  );
});

test("with LM Studio's window known, every review request fits it and none is refused", async (t) => {
  const llm = useLlm(t, flagCue2);
  llm.window = 2500;
  llm.probed = true;
  const { job } = useJob(t, "flag", 3 * REVIEW_BATCH_CUES);

  await queue.processQueue();

  assert.equal(status(job), "done", failure(job));
  assert.equal(llm.overflows, 0, "4000 tokens kept for the reply would not fit");
  assert.ok(
    llm.reviewTokens.every((tokens) => tokens <= 2500),
    llm.reviewTokens.join(", "),
  );
  assert.deepEqual(outcome(job), { status: "reviewed", mode: "flag" });
  assert.deepEqual(
    (await preview(job)).review?.flags.map((flag) => flag.index),
    [2],
  );
});

test("a server that refuses a review request as too long for its window gets smaller ones, and the review finishes", async (t) => {
  const llm = useLlm(t, flagCue2);
  llm.window = 2500;
  const { job } = useJob(t, "flag", 3 * REVIEW_BATCH_CUES);

  await queue.processQueue();

  assert.equal(status(job), "done", failure(job));
  assert.equal(llm.overflows, 1, "the window the refusal names sizes the rest");
  assert.deepEqual(outcome(job), { status: "reviewed", mode: "flag" });
  assert.deepEqual(
    (await preview(job)).review?.flags.map((flag) => flag.index),
    [2],
  );
});

test("a review that cannot fit the window at all says so, and the translation stays as it is", async (t) => {
  const llm = useLlm(t, flagCue2);
  llm.window = 300;
  llm.probed = true;
  const { job, outputPath, translation, srtName } = useJob(t, "fix");

  await queue.processQueue();

  assert.equal(status(job), "done", failure(job));
  assert.deepEqual(outputCues(outputPath), translation);
  assert.deepEqual(outcome(job), { status: "skipped", reason: "too_long" });
  assert.ok(
    logMessages(job).includes(
      `Review skipped for ${srtName}: a request does not fit the model's context window, so the translation stays as it is`,
    ),
  );
});

test("while the review runs, the job says so", async (t) => {
  const llm = useLlm(t, flagCue2);
  llm.stall = () => true;
  const { job } = useJob(t, "flag");
  const reviewing = async () =>
    (await api<{ jobs: { id: number; reviewing_since: number | null }[] }>("GET", "/api/jobs")).body.jobs.find(
      (row) => row.id === job,
    )?.reviewing_since;

  const run = queue.processQueue();
  await waitFor(() => llm.reviews.length === 1, "the review request");
  const during = await reviewing();
  const live = await preview(job);
  assert.equal(live.stage, "reviewing");
  assert.equal(live.completedLines, live.totalLines);
  assert.ok(live.lines.every((line) => line.completed === true));
  assert.equal(typeof live.translationElapsedMs, "number");
  const elapsed = live.translationElapsedMs;
  assert.equal((await preview(job)).translationElapsedMs, elapsed);
  queue.requestJobCancel(job);
  await run;

  assert.equal(typeof during, "number");
  assert.equal(await reviewing(), null);
});

test("a job cancelled during its review ends cancelled with no output, and its saved progress still matches its partial file", async (t) => {
  const llm = useLlm(t, flagCue2);
  llm.stall = () => true;
  const { job, outputPath, translation } = useJob(t, "fix");

  const run = queue.processQueue();
  await waitFor(() => llm.reviews.length === 1, "the review request");
  assert.equal(queue.requestJobCancel(job), true);
  await run;

  assert.equal(failure(job), "Cancelled by user");
  assert.equal(fs.existsSync(outputPath), false);
  assert.deepEqual(outputCues(`${outputPath}.part`), translation);
  const sidecar = JSON.parse(fs.readFileSync(`${outputPath}.part.json`, "utf8"));
  assert.deepEqual(Object.values(sidecar.cues), translation);
  assert.equal(sidecar.review, undefined, "no batch was finished");
  assert.equal(outcome(job), null);
});

test("a flag-mode job stopped during its review goes on without translating again, and leaves no progress behind", async (t) => {
  const llm = useLlm(t, flagCue2);
  llm.stall = () => true;
  const { job, outputPath, translation } = useJob(t, "flag");

  const run = queue.processQueue();
  await waitFor(() => llm.reviews.length === 1, "the review request");
  queue.requestStop();
  await run;
  assert.equal(status(job), "pending", failure(job));
  llm.stall = undefined;
  llm.translated.length = 0;

  await queue.processQueue();

  assert.equal(status(job), "done", failure(job));
  assert.deepEqual(llm.translated, [], "the published translation's progress was kept for the review");
  assert.deepEqual(outputCues(outputPath), translation);
  assert.equal((await preview(job)).review?.flags.length, 1);
  assert.equal(fs.existsSync(`${outputPath}.part.json`), false);
});

test("a job stopped mid-review goes on from its finished batch: not asked again, its flag kept and its correction written once", async (t) => {
  const firstBatch = (lines: Sent[]) => lines[0].index === 1;
  const llm = useLlm(t, (lines) => (firstBatch(lines) ? flagCue2(lines) : []));
  llm.stall = (lines) => !firstBatch(lines);
  const { job, outputPath } = useJob(t, "fix", REVIEW_BATCH_CUES + 2);

  const run = queue.processQueue();
  await waitFor(() => llm.reviews.length === 2, "the second batch");
  queue.requestStop();
  await run;
  assert.equal(status(job), "pending", failure(job));
  assert.equal(fs.existsSync(outputPath), false);
  llm.stall = undefined;
  llm.reviews.length = 0;
  llm.translated.length = 0;

  await queue.processQueue();

  assert.equal(status(job), "done", failure(job));
  assert.deepEqual(llm.translated, [], "every chunk was saved before the stop");
  assert.deepEqual(
    llm.reviews.map((lines) => lines[0].index),
    [REVIEW_BATCH_CUES + 1],
  );
  assert.equal(outputCues(outputPath)[1], CORRECTED);
  assert.deepEqual((await preview(job)).review?.flags, [
    {
      index: 2,
      issue: "meaning",
      note: NOTE,
      suggestion: CORRECTED,
      translation: "Z-cue 2",
      applied: true,
      dismissed: false,
    },
  ]);
});

test("lines a review left out before a stop still count as not reviewed once it goes on", async (t) => {
  const firstBatch = (lines: Sent[]) => lines[0].index === 1;
  const llm = useLlm(t, () => []);
  llm.answer = (lines) => (firstBatch(lines) ? "No flags to report." : []);
  llm.stall = (lines) => !firstBatch(lines);
  const { job } = useJob(t, "flag", REVIEW_BATCH_CUES + 2);

  const run = queue.processQueue();
  await waitFor(() => llm.reviews.some((lines) => !firstBatch(lines)), "the second batch");
  queue.requestStop();
  await run;
  assert.equal(status(job), "pending", failure(job));
  llm.stall = undefined;

  await queue.processQueue();

  assert.equal(status(job), "done", failure(job));
  assert.deepEqual(outcome(job), {
    status: "reviewed",
    mode: "flag",
    gap: { lines: REVIEW_BATCH_CUES, of: REVIEW_BATCH_CUES + 2, reason: "no_answer" },
  });
});

test("Re-translate clears the review: no outcome once it is queued, and no flags left after the next run claims the job", async (t) => {
  useLlm(t, flagCue2);
  const { job } = useJob(t, "flag");
  await queue.processQueue();
  assert.equal(flagRows(job), 1);

  assert.equal(queue.forceJobFromScratch(job), 1);
  assert.equal(outcome(job), null);
  config.setSetting("review_pass", "off");
  await queue.processQueue();

  assert.equal(status(job), "done", failure(job));
  assert.equal(outcome(job), null);
  assert.equal(flagRows(job), 0);
  assert.equal("review" in (await preview(job)), false);
});

test("an edit that writes a flag's suggestion marks it applied, and another edit of the line takes that back", async (t) => {
  useLlm(t, flagCue2);
  const { job, outputPath } = useJob(t, "flag");
  await queue.processQueue();

  const applied = await api("PUT", `/api/jobs/${job}/cues`, { edits: [{ index: 2, text: CORRECTED }] });
  assert.equal(applied.status, 200);
  assert.equal(outputCues(outputPath)[1], CORRECTED);
  assert.equal((await preview(job)).review?.flags[0].applied, true);

  await api("PUT", `/api/jobs/${job}/cues`, { edits: [{ index: 2, text: "Z-cue 2 otra vez" }] });
  assert.equal((await preview(job)).review?.flags[0].applied, false);
});
