// Times a large shared-folder move on a slow disk: how long PUT .../folder takes, and how long a
// translation job of another playlist waits to be claimed while the move runs. The job's output is already
// on disk, so a claim marks it skipped at once and no LLM is needed; the same claim with no move running is
// timed after it as the baseline.
// Usage: node scripts/folder-move-crash/timing.mjs --app=<built app> [--out=<dir>] [--videos=800]
//          [--delay=5] [--runs=5] [--port=3490]
// --delay is milliseconds per file move (one link and one unlink, or one rename), added by kill-points.cjs.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ANCHOR, SERENITY, idOf, seed, writeConfig } from "./seed.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const opt = Object.fromEntries(process.argv.slice(2).map((arg) => arg.replace(/^--/, "").split("=")));
const APP = path.resolve(opt.app);
const OUT = path.resolve(opt.out ?? fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-move-timing-")));
const PORT = Number(opt.port ?? 3490);
const BASE = `http://127.0.0.1:${PORT}`;
const VIDEOS = Number(opt.videos ?? 800);
const DELAY_MS = Number(opt.delay ?? 5);
const RUNS = Number(opt.runs ?? 5);
const Database = createRequire(path.join(APP, "package.json"))("better-sqlite3");

function server(c, log, preload) {
  const env = {
    PATH: process.env.PATH,
    HOST: "127.0.0.1",
    PORT: String(PORT),
    NODE_ENV: "production",
    TZ: "UTC",
    CONFIG_DIR: c.dirs.config,
    DATA_DIR: c.dirs.data,
    MEDIA_DIR: c.dirs.media,
    NOTES_DIR: c.dirs.notes,
    SUBSMELT_YTDLP_BIN: path.join(APP, "src/server/youtube/fake-yt-dlp.mjs"),
    FAKE_YTDLP_STDOUT_FILE: c.listingFile,
    SUBSMELT_MOUNTINFO: c.mountinfo,
    ...(preload
      ? { NODE_OPTIONS: `--require ${path.join(HERE, "kill-points.cjs")}`, FILE_MOVE_DELAY_MS: String(DELAY_MS) }
      : {}),
  };
  const out = fs.openSync(log, "a");
  const child = spawn(process.execPath, ["dist/server/index.js"], { cwd: APP, env, stdio: ["ignore", out, out] });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  return {
    async ready() {
      for (let i = 0; i < 600; i++) {
        if (
          await fetch(`${BASE}/api/health`).then(
            (r) => r.ok,
            () => false,
          )
        )
          return;
        await delay(50);
      }
      throw new Error("the server did not start");
    },
    async stop() {
      child.kill("SIGTERM");
      await exited;
    },
  };
}

async function api(route, method = "GET", body) {
  const res = await fetch(`${BASE}${route}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** Polls the database every 2 ms until the test holds; the time it first held. */
async function whenTrue(db, test, ms = 120_000) {
  for (const end = performance.now() + ms; performance.now() < end; await delay(2))
    if (test(db)) return performance.now();
  throw new Error("timed out");
}

const jobOf = (db, videoId) =>
  db.prepare("SELECT id FROM jobs WHERE srt_path LIKE ?").pluck().get(`%[${videoId}].en.srt`);
const statusOf = (db, id) => db.prepare("SELECT status FROM jobs WHERE id = ?").pluck().get(id);

/** Sets the job waiting and starts the queue; the time from the start request until the job left pending. */
async function claimWait(c, db, id) {
  const writer = new Database(c.dbFile);
  writer.prepare("UPDATE jobs SET status = 'pending', started_at = NULL WHERE id = ?").run(id);
  writer.close();
  const asked = performance.now();
  const started = api("/api/queue/start", "POST", {});
  const left = await whenTrue(db, (d) => statusOf(d, id) !== "pending");
  if ((await started).status !== 200) throw new Error("the queue start was refused");
  return { ms: left - asked, at: left, status: statusOf(db, id) };
}

async function once(index) {
  const root = path.join(OUT, `run-${index}`);
  fs.rmSync(root, { recursive: true, force: true });
  const dirs = Object.fromEntries(["config", "data", "media", "notes"].map((name) => [name, path.join(root, name)]));
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  const c = {
    dirs,
    Database,
    mode: "split",
    source: "Latest",
    target: "Serenity",
    playlist: SERENITY,
    dbFile: path.join(dirs.data, "subsmelt.db"),
    listingFile: path.join(root, "listing.json"),
    mountinfo: path.join(root, "mountinfo"),
  };
  const log = path.join(root, "server.log");
  writeConfig(c);
  let app = server(c, log, false);
  await app.ready();
  const follow = { url: SERENITY, title: "Latest", folder: c.source, mode: "manual", subtitleTaskIds: [1] };
  if ((await api("/api/youtube/playlists", "POST", follow)).status !== 201) throw new Error("follow failed");
  await app.stop();
  seed(c, VIDEOS);

  app = server(c, log, true);
  await app.ready();
  // The start dates every downloaded file before the workers run; the move is timed after that pass.
  for (let i = 0; i < 600 && !/Dated \d+ downloaded file/.test(fs.readFileSync(log, "utf8")); i++) await delay(50);
  await delay(500);
  const db = new Database(c.dbFile, { readonly: true });
  try {
    const during = jobOf(db, idOf("a", 2));
    const idle = jobOf(db, idOf("a", 3));
    const asked = performance.now();
    const put = api(`/api/youtube/playlists/${SERENITY}/folder`, "PUT", { folder: c.target }).then((res) => ({
      ...res,
      at: performance.now(),
    }));
    const recorded = await whenTrue(db, (d) => d.prepare("SELECT 1 FROM youtube_folder_moves").get() !== undefined);
    const claim = await claimWait(c, db, during);
    const answered = await put;
    const putMs = answered.at - asked;
    if (answered.status !== 200) throw new Error(`the move answered ${answered.status}`);
    const baseline = await claimWait(c, db, idle);
    const newDir = path.join(dirs.media, "YouTube", c.target);
    const files = answered.body.plan.media.files + (answered.body.plan.notes?.files ?? 0) + answered.body.plan.backups;
    return {
      files,
      atNew: fs.readdirSync(newDir).length,
      putMs: Math.round(putMs),
      recordedAfterMs: Math.round(recorded - asked),
      claimDuringMoveMs: Math.round(claim.ms),
      claimEndedBeforeMoveDid: claim.at < answered.at,
      claimStatus: claim.status,
      claimIdleMs: Math.round(baseline.ms),
      idleStatus: baseline.status,
      other: ANCHOR,
    };
  } finally {
    db.close();
    await app.stop();
  }
}

const results = [];
for (let i = 0; i < RUNS; i++) {
  const result = await once(i);
  results.push(result);
  console.log(JSON.stringify(result));
}
const spread = (key) => {
  const values = results.map((result) => result[key]).sort((a, b) => a - b);
  return `median ${values[values.length >> 1]} ms, range ${values[0]} to ${values.at(-1)} ms`;
};
console.log(`\n${RUNS} runs, ${results[0].files} files, ${DELAY_MS} ms per file move`);
console.log(`PUT .../folder:                        ${spread("putMs")}`);
console.log(`record written after:                  ${spread("recordedAfterMs")}`);
console.log(`claim of another playlist's job, move: ${spread("claimDuringMoveMs")}`);
console.log(`the same claim, no move running:       ${spread("claimIdleMs")}`);
