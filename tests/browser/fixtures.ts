import { test as base, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type { ReviewResult } from "../../src/shared/review";
import type { CleanupEdit } from "../../src/shared/transcript-cleanup";
import { caseKey } from "../../src/server/media-paths";

const projectRoot = fileURLToPath(new URL("../../", import.meta.url));

interface BrowserJob {
  id: number;
  status: string;
  priority: number;
  error: string | null;
  output_path: string;
}

export interface AppFixture {
  url: string;
  /** The scratch state this server reads, for seeding while it is stopped. */
  directories: { config: string; data: string; media: string };
  heldCalls: () => number;
  answerChunk: (lines: string[]) => void;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  enqueue: (name: string) => Promise<number>;
  /** Writes a subtitle into the library, in a subfolder when `name` has one, without queueing it. */
  addSubtitle: (name: string) => void;
  jobs: () => Promise<BrowserJob[]>;
  settings: () => Promise<Record<string, string>>;
  completeWhileStopped: (jobId: number) => void;
  reviewWhileStopped: (jobId: number, review: ReviewResult) => void;
  claimOutputWhileStopped: (jobId: number, outputPath: string) => void;
  /** What the fake model answers to every review request from now on: these flags. */
  answerReviews: (flags: object[]) => void;
  /** Records that the transcript cleanup changed `edits` in the job's source, which has `cues` cues. */
  cleanupWhileStopped: (jobId: number, cues: number, edits: CleanupEdit[]) => void;
  /** What the fake yt-dlp lists for any playlist from now on. */
  youtubeListing: (listing: object) => void;
}

async function unusedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return port;
}

export async function createApp(browserName: string): Promise<{ app: AppFixture; dispose: () => Promise<void> }> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `subsmelt-browser-${browserName}-`));
  const configDirectory = path.join(directory, "config");
  const dataDirectory = path.join(directory, "data");
  const mediaDirectory = path.join(directory, "media");
  for (const target of [configDirectory, dataDirectory, mediaDirectory]) fs.mkdirSync(target);
  const listingFile = path.join(directory, "youtube-listing.json");
  fs.writeFileSync(listingFile, "{}");
  // A container with nothing mounted at or above the media folder, so every platform reports its download folders
  // as unmounted, the way a Linux runner without this file would.
  const mountinfoFile = path.join(directory, "mountinfo");
  fs.writeFileSync(
    mountinfoFile,
    "1 0 0:1 / / rw,relatime - overlay overlay rw\n2 1 0:2 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw\n",
  );
  let calls = 0;
  const held: ((content: string) => void)[] = [];
  // Review requests wait unanswered, as translation chunks do, until a test gives the review its answer.
  let reviewReply: string | null = null;
  const completion = (content: string) =>
    JSON.stringify({
      id: "browser-review",
      object: "chat.completion",
      created: 0,
      model: "browser-model",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    });
  const model = http.createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.method === "GET") {
      response.end(JSON.stringify({ data: [{ id: "browser-model", object: "model" }] }));
      return;
    }
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const payload = JSON.parse(body) as { stream?: boolean; messages: { role: string; content: string }[] };
      if (reviewReply && payload.messages.some((message) => message.content.includes("meaning errors"))) {
        response.end(completion(reviewReply));
        return;
      }
      const answer = (content: string) => {
        const chunk = (delta: object, finish: string | null) =>
          `data: ${JSON.stringify({ id: "browser-chat", object: "chat.completion.chunk", created: 0, model: "browser-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        if (payload.stream) {
          response.setHeader("content-type", "text/event-stream");
          response.end(`${chunk({ role: "assistant", content }, null)}${chunk({}, "stop")}data: [DONE]\n\n`);
        } else response.end(completion(content));
      };
      if (
        payload.messages.some((message) => message.content.includes("Translate the following movie or series title"))
      ) {
        answer("Une conférence fictive");
        return;
      }
      if (payload.messages.some((message) => message.content.includes("subtitle content analyst"))) {
        response.end(
          JSON.stringify({
            id: "browser-analysis",
            object: "chat.completion",
            created: 0,
            model: "browser-model",
            choices: [
              { index: 0, message: { role: "assistant", content: "A fictional greeting." }, finish_reason: "stop" },
            ],
          }),
        );
        return;
      }
      held.push(answer);
      calls++;
    });
  });
  await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
  const modelPort = (model.address() as net.AddressInfo).port;
  let port = await unusedPort();
  let url = `http://127.0.0.1:${port}`;
  fs.writeFileSync(
    path.join(configDirectory, "config.json"),
    JSON.stringify({
      settings: {
        llm_connections: JSON.stringify([
          {
            id: "browser",
            label: "Browser connection",
            provider: "local",
            endpoint: `http://127.0.0.1:${modelPort}/v1`,
            model: "browser-model",
            apiKey: "",
            enabled: true,
            order: 0,
          },
        ]),
        active_connection_id: "browser",
        auto_scan_interval: "0",
        transcription_enabled: "0",
        gpu_shared: "0",
        context_window: "0",
        request_timeout_s: "30",
      },
      tasks: [
        {
          id: 1,
          source_lang: "Automatic",
          target_lang: "French",
          lang_code: "fr",
          output_pattern: "{{name}}.fr.srt",
          enabled: 1,
          prompt_override: "",
          created_at: new Date().toISOString(),
        },
      ],
      _next_task_id: 2,
    }),
  );
  let child: ChildProcess | undefined;
  let logs = "";

  const stop = async () => {
    const running = child;
    child = undefined;
    if (!running || running.exitCode !== null || running.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => running.once("exit", () => resolve()));
    running.kill("SIGTERM");
    const killTimer = setTimeout(() => running.kill("SIGKILL"), 5_000);
    try {
      await exited;
    } finally {
      clearTimeout(killTimer);
    }
  };

  const start = async () => {
    if (child) throw new Error("Browser test server is already started");
    logs = "";
    child = spawn(process.execPath, ["dist/server/index.js"], {
      cwd: projectRoot,
      env: {
        PATH: process.env.PATH,
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOST: "127.0.0.1",
        PORT: String(port),
        NODE_ENV: "production",
        TZ: "UTC",
        CONFIG_DIR: configDirectory,
        DATA_DIR: dataDirectory,
        MEDIA_DIR: mediaDirectory,
        NOTES_DIR: path.join(mediaDirectory, "Notes"),
        SUBSMELT_YTDLP_BIN: path.join(projectRoot, "src/server/youtube/fake-yt-dlp.mjs"),
        FAKE_YTDLP_STDOUT_FILE: listingFile,
        // A download stays in progress, so the videos behind it stay queued.
        FAKE_YTDLP_SLEEP_MS: "60000",
        FAKE_YTDLP_SLEEP_WHEN_ARG: "--paths",
        SUBSMELT_MOUNTINFO: mountinfoFile,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const capture = (chunk: Buffer) => {
      logs = (logs + chunk.toString()).slice(-50_000);
    };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);
    let launchError: Error | undefined;
    child.once("error", (error) => {
      launchError = error;
    });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (launchError) throw launchError;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Browser test server exited.\n${logs}`);
      const healthy = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(500) }).then(
        (response) => response.ok,
        () => false,
      );
      if (healthy) return;
      await delay(100);
    }
    throw new Error(`Browser test server did not become healthy.\n${logs}`);
  };

  const editStoppedDatabase = (edit: (database: Database.Database) => void) => {
    if (child) throw new Error("Stop the browser test server before editing its recovery fixture");
    const database = new Database(path.join(dataDirectory, "subsmelt.db"));
    try {
      edit(database);
    } finally {
      database.close();
    }
  };

  const get = async <T>(route: string): Promise<T> => {
    const response = await fetch(`${url}${route}`);
    if (!response.ok) throw new Error(`${route} returned ${response.status}`);
    return response.json() as Promise<T>;
  };

  const app: AppFixture = {
    url,
    directories: { config: configDirectory, data: dataDirectory, media: mediaDirectory },
    start,
    stop,
    heldCalls: () => calls,
    answerChunk: (lines) => {
      const answer = held.shift();
      if (!answer) throw new Error("No translation chunk is waiting");
      answer(JSON.stringify(lines));
    },
    jobs: async () => (await get<{ jobs: BrowserJob[] }>("/api/jobs")).jobs,
    settings: () => get<Record<string, string>>("/api/settings"),
    addSubtitle: (name) => {
      const file = path.join(mediaDirectory, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "1\n00:00:00,000 --> 00:00:02,000\nA fictional greeting.\n");
    },
    enqueue: async (name) => {
      const srtPath = path.join(mediaDirectory, name);
      fs.writeFileSync(srtPath, "1\n00:00:00,000 --> 00:00:02,000\nA fictional greeting.\n");
      const response = await fetch(`${url}/api/jobs/translate-file`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ srtPath, taskId: 1 }),
      });
      if (!response.ok) throw new Error(`Queue request failed.\n${await response.text()}`);
      return ((await response.json()) as { jobId: number }).jobId;
    },
    youtubeListing: (listing) => fs.writeFileSync(listingFile, JSON.stringify(listing)),
    answerReviews: (flags) => {
      reviewReply = JSON.stringify({ flags });
    },
    completeWhileStopped: (jobId) =>
      editStoppedDatabase((database) => {
        database.prepare("UPDATE jobs SET status = 'done', completed_cues = 1, total_cues = 1 WHERE id = ?").run(jobId);
      }),
    reviewWhileStopped: (jobId, review) =>
      editStoppedDatabase((database) => {
        const insert = database.prepare(
          "INSERT INTO job_review_flags (job_id, cue_index, issue, note, suggestion, translation, applied) VALUES (?, ?, ?, ?, ?, ?, ?)",
        );
        for (const flag of review.flags) {
          const applied = flag.applied ? 1 : 0;
          insert.run(jobId, flag.index, flag.issue, flag.note, flag.suggestion ?? null, flag.translation, applied);
        }
        database.prepare("UPDATE jobs SET review_pass = ? WHERE id = ?").run(JSON.stringify(review.outcome), jobId);
      }),
    claimOutputWhileStopped: (jobId, outputPath) =>
      editStoppedDatabase((database) => {
        database
          .prepare("UPDATE jobs SET output_path = ?, output_claim = ? WHERE id = ?")
          .run(outputPath, caseKey(outputPath), jobId);
      }),
    cleanupWhileStopped: (jobId, cues, edits) =>
      editStoppedDatabase((database) => {
        const outcome = JSON.stringify({ status: "cleaned", lines: edits.length });
        database.prepare("UPDATE jobs SET transcript_cleanup = ? WHERE id = ?").run(outcome, jobId);
        database
          .prepare(
            "INSERT INTO transcript_cleanups (srt_path, cues, edits) SELECT srt_path, ?, ? FROM jobs WHERE id = ?",
          )
          .run(cues, JSON.stringify(edits), jobId);
      }),
  };

  const dispose = async () => {
    await stop();
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    fs.rmSync(directory, { recursive: true, force: true });
  };
  try {
    // Another process can take the port between unusedPort() and the server's listen. Until a test has used the
    // server, another port does as well.
    for (let attempt = 1; ; attempt++) {
      try {
        await start();
        break;
      } catch (error) {
        if (attempt === 3 || !logs.includes("EADDRINUSE")) throw error;
        await stop();
        port = await unusedPort();
        url = `http://127.0.0.1:${port}`;
        app.url = url;
      }
    }
    return { app, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

export const test = base.extend<{ app: AppFixture }>({
  app: async ({ browserName }, use) => {
    const { app, dispose } = await createApp(browserName);
    try {
      await use(app);
    } finally {
      await dispose();
    }
  },
});
export { expect };
