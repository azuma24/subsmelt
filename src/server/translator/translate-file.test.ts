import "../scratch-state.fixtures.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { translateFile, type TranslateFileOptions, type UsageEvent } from "./engine.js";
import type { ResolvedConnection } from "../connections.js";
import { logger } from "../logger.js";
import { CANARY_LINE } from "./chunk-translator.js";
import { streamable } from "./streaming-chat-fixture.js";

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

type Kind = "analysis" | "chunk" | "single" | "refine";
interface Sent {
  host: string;
  kind: Kind;
  system: string;
  user: string;
  lines: string[];
}

function chatCompletion(content: string): Response {
  const body = {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: "test-model",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

const badRequest = () => new Response('{"error":{"message":"bad request"}}', { status: 400 });

function readRequest(input: string | URL | Request, init?: RequestInit): Sent {
  const host = new URL(String(input instanceof Request ? input.url : input)).host;
  const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: unknown }[] };
  const content = (role: string) => String(body.messages.find((m) => m.role === role)?.content ?? "");
  const system = content("system");
  const user = content("user");
  const payload = () => JSON.parse(user.slice(user.lastIndexOf("\n\n") + 2));
  if (system.includes("subtitle content analyst")) return { host, kind: "analysis", system, user, lines: [] };
  if (user.startsWith("Refine the 'draft'")) {
    const pairs = JSON.parse(user.split("\n\n")[1]) as { draft: string }[];
    return { host, kind: "refine", system, user, lines: pairs.map((pair) => pair.draft) };
  }
  if (user.includes("Translate the following subtitles."))
    return { host, kind: "chunk", system, user, lines: payload() };
  return { host, kind: "single", system, user, lines: [payload() as string] };
}

const translated = (sent: Sent) =>
  chatCompletion(sent.kind === "single" ? `T ${sent.lines[0]}` : JSON.stringify(sent.lines.map((line) => `T ${line}`)));

/** Serves every LLM request with `reply` and records each one in the order it came. */
function useLlm(t: TestContext, reply: (sent: Sent) => Response): Sent[] {
  const sent: Sent[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = streamable((async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input instanceof Request ? input.url : input).endsWith("/models")) {
      return new Response("{}", { status: 200 });
    }
    const request = readRequest(input, init);
    sent.push(request);
    return reply(request);
  }) as typeof fetch);
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  return sent;
}

function useSubtitle(t: TestContext, texts: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-translate-file-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const srtPath = path.join(dir, "Episode 01.srt");
  const srt = texts.map((text, i) => `${i + 1}\n00:00:0${i},000 --> 00:00:0${i},500\n${text}\n`).join("\n");
  fs.writeFileSync(srtPath, srt, "utf8");
  return { dir, srtPath, outputPath: path.join(dir, "Episode 01.fre.srt") };
}

const cueTexts = (filePath: string) =>
  fs
    .readFileSync(filePath, "utf8")
    .trim()
    .split(/\n\n+/)
    .map((cue) => cue.split("\n").slice(2).join("\n").trim());

const SERENITY: ResolvedConnection = {
  id: "serenity",
  label: "Serenity",
  apiKey: "",
  apiHost: "http://serenity.test/v1",
  model: "m",
};
const ANCHOR: ResolvedConnection = {
  id: "anchor",
  label: "Anchor",
  apiKey: "",
  apiHost: "http://anchor.test/v1",
  model: "m",
};

function options(
  files: { srtPath: string; outputPath: string },
  overrides: Partial<TranslateFileOptions> = {},
): TranslateFileOptions {
  return {
    srtPath: files.srtPath,
    outputPath: files.outputPath,
    prompt: "Translate into {{lang}}.\n{{additional}}",
    lang: "French",
    additional: "",
    temperature: 0.3,
    chunkSize: 2,
    contextSize: 0,
    parallelChunks: 1,
    requestTimeoutMs: 5_000,
    disableToolCalls: true,
    connections: [SERENITY],
    llmMode: "single",
    ...overrides,
  };
}

const SCENE = ["Serenity opens", "the door", "Anchor waits", "outside"];
const ANALYSIS = "A short scene.\n- term: Anchor | preferredTranslation: 安可";

test("a file is analysed once, then each chunk is translated and refined in turn, with progress after each chunk", async (t) => {
  const files = useSubtitle(t, SCENE);
  const sent = useLlm(t, (request) => {
    if (request.kind === "analysis") return chatCompletion(ANALYSIS);
    if (request.kind === "refine") return chatCompletion(JSON.stringify(request.lines.map((line) => `R ${line}`)));
    return translated(request);
  });
  const progress: [number, number][] = [];
  const analyses: string[] = [];
  const usage: [string, string][] = [];

  await translateFile(
    options(files, {
      contextSize: 1,
      refinePass: true,
      onProgress: (done, total) => progress.push([done, total]),
      onAnalysis: (analysis) => analyses.push(analysis),
      onUsage: (u: UsageEvent) => usage.push([u.kind, u.connection.id]),
    }),
  );

  assert.deepEqual(
    sent.map((request) => request.kind),
    ["analysis", "chunk", "refine", "chunk", "refine"],
  );
  assert.deepEqual(analyses, [ANALYSIS]);
  const [first, second] = sent.filter((request) => request.kind === "chunk");
  assert.ok(
    first.user.startsWith(
      "[Following context — DO NOT translate these]\nAnchor waits\n\n[Translate ONLY the lines below]\nTranslate the following subtitles.",
    ),
    first.user,
  );
  assert.ok(
    second.user.startsWith(
      "Current Chunk Glossary:\n- Anchor -> 安可\n\n[Preceding context — DO NOT translate these]\nthe door\n\n[Translate ONLY the lines below]\nTranslate the following subtitles.",
    ),
    second.user,
  );
  assert.match(first.system, /\[Context\]\nA short scene\./);
  assert.match(sent[2].system, /\[Context\]\nA short scene\./, "the refinement sees the analysis too");
  assert.deepEqual(progress, [
    [0, 4],
    [2, 4],
    [4, 4],
  ]);
  assert.deepEqual(cueTexts(files.outputPath), [
    "R T Serenity opens",
    "R T the door",
    "R T Anchor waits",
    "R T outside",
  ]);
  assert.deepEqual(usage, [
    ["analysis", "serenity"],
    ["chunk", "serenity"],
    ["refine", "serenity"],
    ["chunk", "serenity"],
    ["refine", "serenity"],
  ]);
});

test("a refinement that answers a different number of lines keeps the first-pass translation", async (t) => {
  const files = useSubtitle(t, SCENE);
  useLlm(t, (request) => {
    if (request.kind === "analysis") return chatCompletion("A short scene.");
    if (request.kind === "refine") return chatCompletion(JSON.stringify(["R only one"]));
    return translated(request);
  });

  await translateFile(options(files, { refinePass: true }));

  assert.deepEqual(cueTexts(files.outputPath), ["T Serenity opens", "T the door", "T Anchor waits", "T outside"]);
});

test("series memory seeds the prompt with the folder's terms and saves the ones the analysis found", async (t) => {
  const files = useSubtitle(t, SCENE);
  const memoryPath = path.join(files.dir, ".subsmelt_glossary.json");
  fs.writeFileSync(memoryPath, JSON.stringify({ terms: { Serenity: "瑟蕊" }, updatedAt: "2026-01-01T00:00:00.000Z" }));
  const sent = useLlm(t, (request) => (request.kind === "analysis" ? chatCompletion(ANALYSIS) : translated(request)));

  await translateFile(options(files, { seriesMemory: true }));

  const [first, second] = sent.filter((request) => request.kind === "chunk");
  assert.match(first.system, /\[Series Glossary\]\n- term: Serenity \| preferredTranslation: 瑟蕊\n\n\[Context\]\n/);
  assert.ok(first.user.startsWith("Current Chunk Glossary:\n- Serenity -> 瑟蕊\n\n"), first.user);
  assert.ok(second.user.startsWith("Current Chunk Glossary:\n- Anchor -> 安可\n\n"), second.user);
  const memory = JSON.parse(fs.readFileSync(memoryPath, "utf8")) as { terms: Record<string, string> };
  assert.deepEqual(memory.terms, { Serenity: "瑟蕊", Anchor: "安可" });
});

test("without series memory the folder's glossary file is neither read nor written", async (t) => {
  const files = useSubtitle(t, SCENE);
  const memoryPath = path.join(files.dir, ".subsmelt_glossary.json");
  const stored = JSON.stringify({ terms: { Serenity: "瑟蕊" }, updatedAt: "2026-01-01T00:00:00.000Z" });
  fs.writeFileSync(memoryPath, stored);
  const sent = useLlm(t, (request) => (request.kind === "analysis" ? chatCompletion(ANALYSIS) : translated(request)));

  await translateFile(options(files));

  assert.doesNotMatch(sent[1].system, /Series Glossary/);
  assert.equal(fs.readFileSync(memoryPath, "utf8"), stored);
});

test("in parallel mode each worker starts its chunks on its own connection", async (t) => {
  const files = useSubtitle(t, SCENE);
  const sent = useLlm(t, (request) =>
    request.kind === "analysis" ? chatCompletion("A short scene.") : translated(request),
  );

  await translateFile(options(files, { connections: [SERENITY, ANCHOR], llmMode: "parallel" }));

  assert.deepEqual(
    sent.filter((request) => request.kind === "chunk").map((request) => [request.host, request.lines]),
    [
      ["serenity.test", ["Serenity opens", "the door"]],
      ["anchor.test", ["Anchor waits", "outside"]],
    ],
  );
  assert.equal(sent[0].host, "serenity.test", "the analysis goes to the first connection");
});

test("a connection that takes over a failed chunk is reported as used and as the active one", async (t) => {
  const files = useSubtitle(t, SCENE);
  useLlm(t, (request) => {
    if (request.kind === "analysis") return chatCompletion("A short scene.");
    return request.host === "serenity.test" ? badRequest() : translated(request);
  });
  const events: string[] = [];

  await translateFile(
    options(files, {
      chunkSize: 4,
      connections: [SERENITY, ANCHOR],
      llmMode: "fallback",
      onConnectionUsed: ({ id }) => events.push(`used ${id}`),
      onConnectionActive: ({ id }) => events.push(`active ${id}`),
      onConnectionError: ({ id }) => events.push(`error ${id}`),
    }),
  );

  assert.deepEqual(events, ["active serenity", "used serenity", "error serenity", "active anchor", "used anchor"]);
  assert.deepEqual(cueTexts(files.outputPath), ["T Serenity opens", "T the door", "T Anchor waits", "T outside"]);
});

test("an analysis that fails on a connection that answers leaves the job translating without context", async (t) => {
  const files = useSubtitle(t, SCENE);
  const sent = useLlm(t, (request) => (request.kind === "analysis" ? badRequest() : translated(request)));
  const phases: boolean[] = [];
  const analyses: string[] = [];

  await translateFile(
    options(files, {
      onAnalysisPhase: (running) => phases.push(running),
      onAnalysis: (analysis) => analyses.push(analysis),
    }),
  );

  assert.deepEqual(phases, [true, false]);
  assert.deepEqual(analyses, []);
  assert.doesNotMatch(sent[1].system, /\[Context\]/);
  assert.deepEqual(cueTexts(files.outputPath), ["T Serenity opens", "T the door", "T Anchor waits", "T outside"]);
});

test("cues left untranslated by a chunk's line fallback are tried once more, then each passes its source through once a canary line after its decline shows the connection translates", async (t) => {
  const files = useSubtitle(t, ["cue 1", "cue 2", "cue 3", "cue 4"]);
  const sent = useLlm(t, (request) => {
    if (request.kind === "analysis") return chatCompletion("A short scene.");
    if (request.kind === "chunk") return badRequest();
    return request.lines[0] === "cue 1" || request.lines[0] === "cue 3" ? badRequest() : translated(request);
  });
  const warnings: string[] = [];
  t.mock.method(logger, "warn", (_category: string, message: string) => {
    warnings.push(message);
  });
  const progress: [number, number][] = [];

  await translateFile(options(files, { chunkSize: 4, onProgress: (done, total) => progress.push([done, total]) }));

  assert.deepEqual(
    sent.map((request) => `${request.kind} ${request.lines.join(",")}`),
    [
      "analysis ",
      "chunk cue 1,cue 2,cue 3,cue 4",
      "single cue 1",
      "single cue 2",
      "single cue 3",
      "single cue 4",
      "single cue 1",
      `single ${CANARY_LINE}`,
      "single cue 3",
      `single ${CANARY_LINE}`,
    ],
  );
  assert.deepEqual(cueTexts(files.outputPath), ["cue 1", "T cue 2", "cue 3", "T cue 4"]);
  assert.deepEqual(progress, [
    [0, 4],
    [1, 4],
    [2, 4],
    [2, 4],
    [3, 4],
    [4, 4],
  ]);
  const passedThrough = warnings.filter((message) =>
    message.startsWith("Per-line fallback failed for a cue; passing source text through: "),
  );
  assert.equal(passedThrough.length, 2);
});

test("a chunk whose lines fail three times in a row fails the job and publishes nothing", async (t) => {
  const files = useSubtitle(t, SCENE);
  useLlm(t, (request) => (request.kind === "analysis" ? chatCompletion("A short scene.") : badRequest()));

  await assert.rejects(translateFile(options(files, { chunkSize: 4 })), /Per-line fallback aborted after 3/);

  assert.equal(fs.existsSync(files.outputPath), false);
});
