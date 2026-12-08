// One run of the folder-move crash harness: seeds a temporary SubSmelt, asks for a move of Latest to
// Serenity, kills the server with SIGKILL at one point, changes the disk the way one condition says,
// starts it again until nothing changes, and checks what it left.
// Usage: node run.mjs --app=<built app> --root=<empty dir> --mode=whole|split --kill=<KILL_AT|none>
//          --condition=<name> [--videos=20] [--port=3441]
// Prints one JSON line. "problems" is empty when every check held.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { bringVolumeBack, conditions } from "./conditions.mjs";
import { SERENITY, seed, writeConfig } from "./seed.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const opt = Object.fromEntries(process.argv.slice(2).map((arg) => arg.replace(/^--/, "").split("=")));
const APP = path.resolve(opt.app);
const ROOT = path.resolve(opt.root);
const PORT = Number(opt.port ?? 3441);
const BASE = `http://127.0.0.1:${PORT}`;
const Database = createRequire(path.join(APP, "package.json"))("better-sqlite3");

fs.rmSync(ROOT, { recursive: true, force: true });
const dirs = Object.fromEntries(["config", "data", "media", "notes"].map((name) => [name, path.join(ROOT, name)]));
for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
const c = {
  dirs,
  Database,
  mode: opt.mode,
  source: "Latest",
  target: "Serenity",
  playlist: SERENITY,
  dbFile: path.join(dirs.data, "subsmelt.db"),
  listingFile: path.join(ROOT, "listing.json"),
  mountinfo: path.join(ROOT, "mountinfo"),
};
const LOG = path.join(ROOT, "server.log");
writeConfig(c);

let child;
let exited;
async function start(killAt) {
  const out = fs.openSync(LOG, "a");
  const env = {
    PATH: process.env.PATH,
    HOST: "127.0.0.1",
    PORT: String(PORT),
    NODE_ENV: "production",
    TZ: "UTC",
    CONFIG_DIR: dirs.config,
    DATA_DIR: dirs.data,
    MEDIA_DIR: dirs.media,
    NOTES_DIR: dirs.notes,
    SUBSMELT_YTDLP_BIN: path.join(APP, "src/server/youtube/fake-yt-dlp.mjs"),
    FAKE_YTDLP_STDOUT_FILE: c.listingFile,
    SUBSMELT_MOUNTINFO: c.mountinfo,
    ...(killAt ? { KILL_AT: killAt, NODE_OPTIONS: `--require ${path.join(HERE, "kill-points.cjs")}` } : {}),
  };
  child = spawn(process.execPath, ["dist/server/index.js"], { cwd: APP, env, stdio: ["ignore", out, out] });
  exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  for (let i = 0; i < 300; i++) {
    if (
      await fetch(`${BASE}/api/health`).then(
        (r) => r.ok,
        () => false,
      )
    )
      return true;
    if (await Promise.race([exited, delay(100).then(() => null)])) return false;
  }
  return false;
}
async function stop() {
  child.kill("SIGTERM");
  return exited;
}
async function api(route, method = "GET", body) {
  const started = performance.now();
  try {
    const res = await fetch(`${BASE}${route}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null), ms: performance.now() - started };
  } catch (error) {
    return { status: "dropped", error: String(error.cause?.code ?? error), ms: performance.now() - started };
  }
}

const TREES = {
  media: path.join(dirs.media, "YouTube"),
  notes: dirs.notes,
  originals: path.join(dirs.data, "corrections-originals"),
};
const filesBelow = (dir) =>
  fs.existsSync(dir)
    ? fs
        .readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => path.relative(dir, path.join(e.parentPath, e.name)))
        .sort()
    : [];
/** Every file by tree and name, wherever it is: a file the app deleted is missing from the next one. */
const inventory = () =>
  Object.entries(TREES)
    .flatMap(([tree, dir]) => filesBelow(dir).map((file) => `${tree}:${path.basename(file)}`))
    .sort();

function snapshot() {
  const db = new Database(c.dbFile, { readonly: true });
  try {
    const all = (sql) => db.prepare(sql).all();
    const config = JSON.parse(fs.readFileSync(path.join(dirs.config, "config.json"), "utf8"));
    return {
      move: all("SELECT playlist_id, source, target, move, phase, error FROM youtube_folder_moves"),
      playlists: all("SELECT id, json_extract(follow, '$.folder') AS folder FROM youtube_playlists ORDER BY id"),
      videos: all(
        "SELECT video_id, playlist_id, status, media_path, subtitle_path, note_path FROM youtube_videos ORDER BY video_id",
      ),
      jobs: all("SELECT id, status, srt_path, output_path, video_path, output_claim FROM jobs ORDER BY id"),
      usage: all("SELECT DISTINCT src FROM llm_usage ORDER BY src"),
      settings: all("SELECT path, automation FROM folder_settings ORDER BY path"),
      baseline: all("SELECT folder, path_key FROM folder_baseline ORDER BY folder, path_key"),
      scopes: JSON.parse(config.settings?.correction_rule_sets ?? "[]").flatMap((set) => set.paths),
      disk: Object.fromEntries(Object.entries(TREES).map(([tree, dir]) => [tree, filesBelow(dir)])),
    };
  } finally {
    db.close();
  }
}

/** Stored paths that name no file on disk. */
function dangling(state) {
  const gone = [];
  for (const video of state.videos) {
    for (const column of ["media_path", "subtitle_path"])
      if (video[column] && !fs.existsSync(path.join(dirs.media, video[column])))
        gone.push(`${video.video_id}.${column}`);
    if (video.note_path && !fs.existsSync(video.note_path)) gone.push(`${video.video_id}.note_path`);
  }
  for (const job of state.jobs) {
    if (!fs.existsSync(job.srt_path)) gone.push(`job ${job.id} srt_path`);
    if (job.status === "done" && !fs.existsSync(job.output_path)) gone.push(`job ${job.id} output_path`);
  }
  return gone;
}

/** The manifest of the record a killed run left: every file with its path at both ends and its size. */
function manifestOf(state) {
  const row = state.move[0];
  if (!row) return null;
  const record = JSON.parse(row.move);
  const folders = { media: record.media, notes: record.notes, originals: record.media };
  const root = { media: dirs.media, notes: dirs.notes, originals: TREES.originals };
  return Object.entries(record.files).flatMap(([tree, files]) =>
    files.map(([name, size]) => ({
      old: path.join(root[tree], folders[tree].from, name),
      moved: path.join(root[tree], folders[tree].to, name),
      size,
    })),
  );
}
const isAt = (file, size) => fs.existsSync(file) && fs.statSync(file).size === size;

// ---- setup ----
if (!(await start())) throw new Error("the first start failed");
const followed = await api("/api/youtube/playlists", "POST", {
  url: SERENITY,
  title: "Latest",
  folder: c.source,
  mode: "manual",
  subtitleTaskIds: [1],
});
if (followed.status !== 201) throw new Error(`follow failed: ${JSON.stringify(followed)}`);
await stop();
seed(c, Number(opt.videos ?? 20));
const seeded = snapshot();

// ---- the killed run ----
const killAt = opt.kill === "none" ? null : opt.kill;
if (!(await start(killAt))) throw new Error("the start of the run to kill failed");
let probing = true;
const gaps = [];
const probe = (async () => {
  while (probing) {
    const started = performance.now();
    await fetch(`${BASE}/api/health`).catch(() => null);
    gaps.push(performance.now() - started);
  }
})();
const plan = opt.plan
  ? await api(`/api/youtube/playlists/${SERENITY}/folder/preview`, "POST", { folder: c.target })
  : null;
const put = await api(`/api/youtube/playlists/${SERENITY}/folder`, "PUT", { folder: c.target });
probing = false;
await probe;
const killed = await Promise.race([exited, delay(killAt ? 5000 : 0).then(() => null)]);
if (!killed) await stop();
const afterKill = snapshot();
const manifest = manifestOf(afterKill);

// ---- the condition, then starts until one changes nothing ----
const untouched = inventory();
const { away = false } = conditions[opt.condition](c) ?? {};
// A volume that is away hides its files; every other condition leaves what the app may not delete.
const expected = away ? untouched : inventory();
const starts = [];
async function restart() {
  fs.appendFileSync(LOG, `\n==== RESTART ${starts.length + 1} ====\n`);
  const ok = await start();
  if (ok) await stop();
  const log = fs.readFileSync(LOG, "utf8").split(`==== RESTART ${starts.length + 1} ====`)[1] ?? "";
  starts.push({ ok, state: snapshot(), inventory: inventory(), finished: /Finished moving the folder/.test(log), log });
  return starts.at(-1);
}
const problems = [];
const first = await restart();
if (away) {
  // With its volume away the move must wait: nothing is recorded as moved and nothing is forgotten.
  if (manifest && first.state.move.length !== 1) problems.push("the move's record went while its volume was away");
  if (first.finished) problems.push("claimed finished while the volume was away");
  if (!isDeepStrictEqual(first.state.videos, afterKill.videos))
    problems.push("records changed while the volume was away");
  bringVolumeBack(c);
  await restart();
}
const settled = starts.at(-1);
const again = await restart();

// ---- checks ----
if (starts.some((s) => !s.ok)) problems.push("a start failed");
if (killAt && killed?.signal !== "SIGKILL") problems.push("the kill point never fired");
const lost = expected.filter((file) => !settled.inventory.includes(file));
if (lost.length > 0) problems.push(`${lost.length} files gone from disk, such as ${lost[0]}`);
const extra = settled.inventory.filter((file) => !expected.includes(file));
if (extra.length > 0) problems.push(`${extra.length} files appeared, such as ${extra[0]}`);
const stopped = settled.state.move.length === 1 && settled.state.move[0].error !== null;
const unresolved = dangling(settled.state);
if (unresolved.length > 0 && !stopped)
  problems.push(`${unresolved.length} records name no file and the move is not stopped, such as ${unresolved[0]}`);
if (settled.state.move.length === 1 && !stopped) problems.push("a record of the move is left without a reason");
const rowsOf = (state) => state.videos.filter((video) => video.playlist_id === SERENITY);
if (stopped && afterKill.move[0]?.phase === "moving" && !isDeepStrictEqual(rowsOf(settled.state), rowsOf(afterKill)))
  problems.push("records were rewritten by a move that stopped");
const finished = starts.some((s) => s.finished);
if (finished) {
  const notMoved = (manifest ?? []).filter((file) => !isAt(file.moved, file.size) || isAt(file.old, file.size));
  if (!manifest) problems.push("claimed finished with no record of a move");
  if (notMoved.length > 0)
    problems.push(`claimed finished with ${notMoved.length} listed files not at their new path alone`);
  if (unresolved.length > 0) problems.push("claimed finished while records name no file");
  if (settled.state.move.length > 0) problems.push("claimed finished and kept the record");
}
const folder = settled.state.playlists.find((playlist) => playlist.id === SERENITY)?.folder;
if (!stopped && manifest && !finished && folder === c.target)
  problems.push("the playlist names the new folder without the move being called finished");
const changed = Object.keys(settled.state).filter((key) => !isDeepStrictEqual(settled.state[key], again.state[key]));
if (changed.length > 0 || !isDeepStrictEqual(settled.inventory, again.inventory))
  problems.push(`one more start changed ${changed.join(", ") || "the files"}`);

const outcome = stopped
  ? "stopped"
  : finished
    ? "finished"
    : manifest
      ? folder === c.target
        ? "moved"
        : "unchanged"
      : folder === c.target
        ? "moved before the kill"
        : "never recorded";
const result = {
  mode: opt.mode,
  kill: opt.kill,
  condition: opt.condition,
  put: put.status,
  signal: killed?.signal ?? null,
  phaseAtKill: afterKill.move[0]?.phase ?? null,
  outcome,
  folder,
  files: manifest?.length ?? null,
  unresolved: unresolved.length,
  stoppedBecause: stopped ? settled.state.move[0].error : null,
  putMs: Math.round(put.ms),
  planMs: plan && Math.round(plan.ms),
  planFiles: plan?.body && plan.body.media.files + (plan.body.notes?.files ?? 0) + plan.body.backups,
  maxHealthMs: Math.round(Math.max(0, ...gaps)),
  probes: gaps.length,
  problems,
};
fs.writeFileSync(
  path.join(ROOT, "result.json"),
  JSON.stringify({ result, seeded, afterKill, starts: starts.map(({ log, ...rest }) => rest) }, null, 1),
);
console.log(JSON.stringify(result));
