import "../scratch-state.fixtures.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { translateFile, type TranslateFileOptions } from "./engine.js";
import { UNTRANSLATED_RETRY } from "./fallback-policy.js";
import { streamable } from "./streaming-chat-fixture.js";

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

const CHINESE: Record<string, string> = {
  "Where are you going?": "你要去哪裡？",
  "I have to go home now.": "我現在得回家了。",
  "John Smith": "John Smith",
  "It is raining again.": "又下雨了。",
  "Call me tomorrow.": "明天打給我。",
  "Good night, everyone.": "大家晚安。",
};

function completion(content: string): Response {
  const body = {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: "m",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  };
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

/** Serves every chunk request with `reply`'s lines, and records the lines of each chunk request in order. */
function useLlm(t: TestContext, reply: (lines: string[], asked: number) => string[]): string[][] {
  const chunks: string[][] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = streamable((async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input instanceof Request ? input.url : input).endsWith("/models")) return new Response("{}");
    const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: unknown }[] };
    const user = String(body.messages.find((m) => m.role === "user")?.content ?? "");
    const payload: unknown = JSON.parse(user.slice(user.lastIndexOf("\n\n") + 2));
    if (!Array.isArray(payload)) return completion(`T ${payload}`);
    chunks.push(payload);
    return completion(JSON.stringify(reply(payload, chunks.length)));
  }) as typeof fetch);
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  return chunks;
}

function useSubtitle(t: TestContext, texts: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-untranslated-retry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const srtPath = path.join(dir, "Episode 01.srt");
  const time = (i: number) => `00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`;
  const srt = texts.map((text, i) => `${i + 1}\n${time(i)},000 --> ${time(i)},500\n${text}\n`).join("\n");
  fs.writeFileSync(srtPath, srt, "utf8");
  return { srtPath, outputPath: path.join(dir, "Episode 01.cht.srt") };
}

const cueTexts = (filePath: string) =>
  fs
    .readFileSync(filePath, "utf8")
    .trim()
    .split(/\n\n+/)
    .map((cue) => cue.split("\n").slice(2).join("\n").trim());

function options(files: { srtPath: string; outputPath: string }, chunkSize: number): TranslateFileOptions {
  return {
    srtPath: files.srtPath,
    outputPath: files.outputPath,
    prompt: "Translate into {{lang}}.\n{{additional}}",
    lang: "Traditional Chinese",
    additional: "",
    temperature: 0.3,
    chunkSize,
    contextSize: 0,
    parallelChunks: 1,
    requestTimeoutMs: 5_000,
    disableToolCalls: true,
    connections: [{ id: "serenity", label: "Serenity", apiKey: "", apiHost: "http://serenity.test/v1", model: "m" }],
    llmMode: "single",
    savedAnalysis: "A short scene.",
  };
}

test("two lines of an English to Traditional Chinese chunk that come back in English are asked again alone, and translated", async (t) => {
  const lines = Object.keys(CHINESE);
  const files = useSubtitle(t, lines);
  const keptInEnglish = ["I have to go home now.", "It is raining again."];
  const chunks = useLlm(t, (asked, n) =>
    asked.map((line) => (n === 1 && keptInEnglish.includes(line) ? line : CHINESE[line])),
  );

  const report = await translateFile(options(files, lines.length));

  assert.deepEqual(chunks, [lines, keptInEnglish], "only the two English lines are asked again, the name is not");
  assert.deepEqual(report, { keptSource: 0, untranslated: 0 });
  assert.deepEqual(
    cueTexts(files.outputPath),
    lines.map((line) => CHINESE[line]),
  );
});

test("a line that comes back in English again keeps the model's answer, and retries stop at the file's budget", async (t) => {
  const chunkCount = UNTRANSLATED_RETRY.roundsPerFile + 3;
  const lines = Array.from({ length: chunkCount }, (_, i) => [
    `Where are you going, ${i}?`,
    "Call me tomorrow.",
  ]).flat();
  const files = useSubtitle(t, lines);
  const chunks = useLlm(t, (asked) => asked.map((line) => CHINESE[line] ?? line));

  const report = await translateFile(options(files, 2));

  assert.deepEqual(report, { keptSource: 0, untranslated: chunkCount }, "every English line is counted");
  const retries = chunks.filter((asked) => asked.length === 1);
  assert.equal(retries.length, UNTRANSLATED_RETRY.roundsPerFile, "one retry per chunk until the budget is spent");
  assert.equal(new Set(retries.map(([line]) => line)).size, retries.length, "no chunk is retried twice");
  assert.deepEqual(
    cueTexts(files.outputPath),
    lines.map((line) => CHINESE[line] ?? line),
  );
});

test("a line that stayed untranslated in a chunk saved before a stop is still counted when the job resumes", async (t) => {
  const lines = ["Where are you going, Anchor?", "Call me tomorrow.", "It is raining again.", "Good night, everyone."];
  const files = useSubtitle(t, lines);
  const stop = new AbortController();
  const chunks = useLlm(t, (asked) => {
    if (asked.includes("It is raining again.")) stop.abort("stop_requested");
    return asked.map((line) => CHINESE[line] ?? line);
  });
  const resumable = { ...options(files, 2), resumeKey: "serenity-episode-1" };

  await assert.rejects(translateFile({ ...resumable, abortSignal: stop.signal }), /STOP_REQUESTED/);
  chunks.length = 0;
  const report = await translateFile(resumable);

  assert.deepEqual(
    chunks,
    [["Where are you going, Anchor?"], ["It is raining again.", "Good night, everyone."]],
    "only the saved chunk's untranslated line is sent again",
  );
  assert.deepEqual(report, { keptSource: 0, untranslated: 1 });
});

test("a line saved untranslated before a stop is asked again when the job resumes, and translated", async (t) => {
  const lines = ["Where are you going?", "I have to go home now.", "It is raining again.", "Good night, everyone."];
  const files = useSubtitle(t, lines);
  const stop = new AbortController();
  let modelKeepsEnglish = true;
  const chunks = useLlm(t, (asked) => {
    if (asked.includes("It is raining again.")) stop.abort("stop_requested");
    return asked.map((line) => (modelKeepsEnglish && line === "I have to go home now." ? line : CHINESE[line]));
  });
  const resumable = { ...options(files, 2), resumeKey: "serenity-episode-2" };

  await assert.rejects(translateFile({ ...resumable, abortSignal: stop.signal }), /STOP_REQUESTED/);
  chunks.length = 0;
  modelKeepsEnglish = false;
  const report = await translateFile(resumable);

  assert.deepEqual(chunks, [["I have to go home now."], ["It is raining again.", "Good night, everyone."]]);
  assert.deepEqual(report, { keptSource: 0, untranslated: 0 });
  assert.deepEqual(
    cueTexts(files.outputPath),
    lines.map((line) => CHINESE[line]),
  );
});

/** Chunks of two lines: a question the model translates, and a line it sends back in English. */
const echoChunks = (count: number) =>
  Array.from({ length: count }, (_, i) => [`Where are you going, ${i}?`, `Call me tomorrow at ${i}.`]).flat();
const translateQuestions = (asked: string[]) => asked.map((line) => (line.startsWith("Where") ? "你要去哪裡？" : line));

/** Runs a resumable job until it first asks for the line `stopAt`, so the chunks before it are saved. */
async function useStoppedRun(
  t: TestContext,
  resumable: TranslateFileOptions,
  stopAt: string,
  reply: (asked: string[]) => string[],
): Promise<string[][]> {
  const stop = new AbortController();
  const chunks = useLlm(t, (asked) => {
    if (asked.includes(stopAt)) stop.abort("stop_requested");
    return reply(asked);
  });
  await assert.rejects(translateFile({ ...resumable, abortSignal: stop.signal }), /STOP_REQUESTED/);
  chunks.length = 0;
  return chunks;
}

test("saved lines asked again on resume spend their own budget, so new chunks keep the file's", async (t) => {
  const saved = UNTRANSLATED_RETRY.roundsPerResume + 1;
  const lines = echoChunks(saved + UNTRANSLATED_RETRY.roundsPerFile);
  const files = useSubtitle(t, lines);
  const resumable = { ...options(files, 2), resumeKey: "serenity-episode-3" };
  const chunks = await useStoppedRun(t, resumable, lines[saved * 2], translateQuestions);

  await translateFile(resumable);

  const savedLines = new Set(lines.slice(0, saved * 2));
  const retries = chunks.filter((asked) => asked.length === 1);
  assert.equal(
    retries.filter(([line]) => savedLines.has(line)).length,
    UNTRANSLATED_RETRY.roundsPerResume,
    "saved chunks are asked again up to the resume budget",
  );
  assert.equal(
    retries.filter(([line]) => !savedLines.has(line)).length,
    UNTRANSLATED_RETRY.roundsPerFile,
    "every new chunk is still asked again",
  );
});

test("a resume whose server fails stops asking saved lines again at the first failure", async (t) => {
  const lines = echoChunks(4);
  const files = useSubtitle(t, lines);
  const resumable = { ...options(files, 2), resumeKey: "serenity-episode-4" };
  await useStoppedRun(t, resumable, lines[6], translateQuestions);
  const asked: unknown[] = [];
  globalThis.fetch = streamable((async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input instanceof Request ? input.url : input).endsWith("/models")) return new Response("{}");
    const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: unknown }[] };
    const user = String(body.messages.find((m) => m.role === "user")?.content ?? "");
    asked.push(JSON.parse(user.slice(user.lastIndexOf("\n\n") + 2)));
    return new Response(JSON.stringify({ error: { message: "fake 500" } }), { status: 500 });
  }) as typeof fetch);

  await assert.rejects(translateFile(resumable), /fake 500/);

  const reasked = asked.filter((lines) => Array.isArray(lines) && lines.every((line) => line.startsWith("Call me")));
  assert.deepEqual(new Set(reasked.flat()), new Set([lines[1]]), "only the first saved chunk is asked again");
});

test("a retry that comes back blank or still in English leaves the first answer in place", async (t) => {
  const lines = ["Where are you going?", "I have to go home now.", "It is raining again."];
  const files = useSubtitle(t, lines);
  useLlm(t, (asked, n) => {
    if (n === 1) return ["你要去哪裡？", "I have to go home now, really.", "It is raining again!"];
    return asked.map((line) => (line === "I have to go home now." ? "" : "Sorry, I cannot translate that."));
  });

  const report = await translateFile(options(files, lines.length));

  assert.deepEqual(cueTexts(files.outputPath), [
    "你要去哪裡？",
    "I have to go home now, really.",
    "It is raining again!",
  ]);
  assert.deepEqual(report, { keptSource: 0, untranslated: 2 });
});

test("a command sent back as written is not asked again, and is not counted untranslated", async (t) => {
  const lines = ["Where are you going?", "npm install react"];
  const files = useSubtitle(t, lines);
  const chunks = useLlm(t, () => ["你要去哪裡？", "npm install react"]);

  const report = await translateFile(options(files, lines.length));

  assert.deepEqual(chunks, [lines]);
  assert.deepEqual(cueTexts(files.outputPath), ["你要去哪裡？", "npm install react"]);
  assert.deepEqual(report, { keptSource: 0, untranslated: 0 });
});

test("lines that keep English terms on purpose, in the singular, are not asked again or counted untranslated", async (t) => {
  const lines = ["Where are you going?", "plugins and hooks", "workflows versus agents"];
  const files = useSubtitle(t, lines);
  const chunks = useLlm(t, () => ["你要去哪裡？", "plugin 和 hook", "workflow 對比 agent"]);

  const report = await translateFile(options(files, lines.length));

  assert.deepEqual(chunks, [lines]);
  assert.deepEqual(cueTexts(files.outputPath), ["你要去哪裡？", "plugin 和 hook", "workflow 對比 agent"]);
  assert.deepEqual(report, { keptSource: 0, untranslated: 0 });
});

test("a line the last sweep gets back in English is counted as untranslated", async (t) => {
  const lines = ["Where are you going?", "I have to go home now."];
  const files = useSubtitle(t, lines);
  const originalFetch = globalThis.fetch;
  const declined = new Set<string>();
  globalThis.fetch = streamable((async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input instanceof Request ? input.url : input).endsWith("/models")) return new Response("{}");
    const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: unknown }[] };
    const user = String(body.messages.find((m) => m.role === "user")?.content ?? "");
    const payload: unknown = JSON.parse(user.slice(user.lastIndexOf("\n\n") + 2));
    if (Array.isArray(payload)) return completion("[]");
    const line = String(payload);
    if (line === "I have to go home now." && !declined.has(line)) {
      declined.add(line);
      return new Response(JSON.stringify({ error: { message: "refused" } }), { status: 400 });
    }
    if (line === "I have to go home now.") return completion(line);
    return completion(CHINESE[line] ?? "早安。");
  }) as typeof fetch);
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const report = await translateFile(options(files, 2));

  assert.deepEqual(cueTexts(files.outputPath), ["你要去哪裡？", "I have to go home now."]);
  assert.deepEqual(report, { keptSource: 0, untranslated: 1 });
});
