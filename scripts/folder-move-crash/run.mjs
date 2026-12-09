// One run of the folder-move crash harness: seeds a temporary SubSmelt, asks for a move of Latest to
// Serenity, kills the server with SIGKILL at one point, changes the disk the way one scenario says,
// starts it again and lets the scenario act on it, then starts it twice more and checks what it left.
// Usage: node run.mjs --app=<built app> --root=<empty dir> --mode=whole|split --kill=<KILL_AT|none>
//          --scenario=<name> [--videos=20] [--port=3441] [--nolinks] [--delay=<ms per file move>]
// Prints one JSON line. "problems" is empty when every check held; "na" names why a scenario could not
// be set up at this kill point.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { countsOf, dangling, hashes, inventory, listedFiles, sha, snapshot } from "./observe.mjs";
import { bringVolumeBack, scenarios } from "./scenarios.mjs";
import { SERENITY, seed, writeConfig } from "./seed.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const opt = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const [key, value = "1"] = arg.replace(/^--/, "").split("=");
    return [key, value];
  }),
);
const APP = path.resolve(opt.app);
const ROOT = path.resolve(opt.root);
const PORT = Number(opt.port ?? 3441);
const BASE = `http://127.0.0.1:${PORT}`;
const Database = createRequire(path.join(APP, "package.json"))("better-sqlite3");
const scenarioName = opt.scenario ?? opt.condition ?? "untouched";
const scenario = scenarios[scenarioName];
if (!scenario) throw new Error(`no scenario ${scenarioName}`);

fs.rmSync(ROOT, { recursive: true, force: true });
const dirs = Object.fromEntries(["config", "data", "media", "notes"].map((name) => [name, path.join(ROOT, name)]));
for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
const c = {
  root: ROOT,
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
async function start(killAt = null, slowMs = 0) {
  const out = fs.openSync(LOG, "a");
  const delayMs = opt.delay ?? (slowMs || null);
  const preload = killAt || opt.nolinks || delayMs || scenario.failName;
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
    ...(preload ? { NODE_OPTIONS: `--require ${path.join(HERE, "kill-points.cjs")}` } : {}),
    ...(killAt ? { KILL_AT: killAt, FS_OPS_LOG: path.join(ROOT, "fs-ops.log") } : {}),
    ...(opt.nolinks ? { NO_LINKS: "1" } : {}),
    ...(delayMs ? { FILE_MOVE_DELAY_MS: String(delayMs) } : {}),
    ...(scenario.failName ? { FAIL_NAME: scenario.failName } : {}),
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
const lexists = (file) => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
const readDb = (work) => {
  const db = new Database(c.dbFile, { readonly: true });
  try {
    return work(db);
  } finally {
    db.close();
  }
};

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
seed(c, Number(opt.videos ?? 20), scenario.seed);
const seededHashes = hashes(dirs);

// ---- what the scenario does, and what it is allowed to have lost ----
const problems = [];
const ledger = { removed: [], written: [], removedNames: new Set(), touchedNames: new Set(), writtenAt: new Set() };
const finishes = [];
const calls = [];
/** Every call a scenario makes, as asked and answered, so a pass shows what it rests on. */
async function scenarioApi(route, method = "GET", body) {
  const res = await api(route, method, body);
  calls.push(`${method} ${route} -> ${res.status}${res.body?.code ? ` ${res.body.code}` : ""}`);
  return res;
}
let listed = [];
const notMovedAlone = (file) => lexists(file.old) && !ledger.writtenAt.has(file.old);
/** Why the move may not be called finished now, or null: its record, its folder, or a listed file left at an old path. */
function unfinishedNow() {
  const { record, folder } = readDb((db) => ({
    record: db.prepare("SELECT 1 FROM youtube_folder_moves WHERE playlist_id = ?").get(SERENITY),
    folder: db
      .prepare("SELECT json_extract(follow, '$.folder') FROM youtube_playlists WHERE id = ?")
      .pluck()
      .get(SERENITY),
  }));
  if (record) return "and kept the move's record";
  if (folder !== c.target) return `and the playlist names ${folder}`;
  const left = listed.filter(notMovedAlone);
  return left.length > 0 ? `with ${left.length} listed files at an old path, such as ${left[0].old}` : null;
}
const r = {
  c,
  listed,
  root: ROOT,
  api: scenarioApi,
  subject: null,
  skipped: null,
  forgotten: false,
  na(reason) {
    r.skipped = reason;
  },
  expect(ok, message) {
    if (!ok) problems.push(message);
  },
  sleep: (ms) => delay(ms),
  async until(test, ms) {
    for (const end = Date.now() + ms; Date.now() < end; await delay(20)) if (test()) return true;
    return test();
  },
  sql(sql, ...args) {
    const db = new Database(c.dbFile);
    try {
      db.prepare(sql).run(...args);
    } finally {
      db.close();
    }
  },
  get: (sql, ...args) => readDb((db) => db.prepare(sql).get(...args)),
  value: (sql, ...args) =>
    readDb((db) =>
      db
        .prepare(sql)
        .pluck()
        .get(...args),
    ),
  all: (sql, ...args) => readDb((db) => db.prepare(sql).all(...args)),
  hashesNow: () => hashes(dirs),
  /** What the server running now has logged since it started. */
  log: () => fs.readFileSync(LOG, "utf8").split("\n==== START ").at(-1),
  hashAt: (file) => (fs.existsSync(file) && fs.statSync(file).isFile() ? sha(fs.readFileSync(file)) : null),
  obstruct(dir) {
    fs.mkdirSync(dir, { recursive: true });
  },
  denied: null,
  /** Takes every permission from the folder for the start that resumes the move, until allow() gives them back. */
  deny(dir) {
    r.denied = { dir, mode: fs.statSync(dir).mode };
  },
  allow() {
    if (r.denied) fs.chmodSync(r.denied.dir, r.denied.mode);
    r.denied = null;
  },
  /** A file that must stay where it is written; everything else a disturbance changes is read from the disk. */
  write(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    ledger.written.push({ file, hash: sha(text), stays: true });
    ledger.writtenAt.add(file);
  },
  change(file) {
    fs.appendFileSync(file, "\n(changed in place after the kill)\n");
    return sha(fs.readFileSync(file));
  },
  remove(file) {
    if (lexists(file)) fs.rmSync(file);
  },
  /** Runs work that is allowed to change these files through the server, and records what it changed. */
  async serverWrites(files, work) {
    const before = files.map((file) => r.hashAt(file));
    await work();
    return files.filter((file, i) => {
      const after = r.hashAt(file);
      if (after === before[i]) return false;
      if (before[i]) ledger.removed.push(before[i]);
      if (after) ledger.written.push({ file, hash: after, stays: false });
      return true;
    });
  },
  /** Stops the server and starts it again, with a kill point when one is given. */
  async restart(killAt = null) {
    await down();
    await up(killAt ? `killed at ${killAt}` : "restart", killAt);
    return starts.at(-1).ok;
  },
  /** A call that finishes or ends the move: a 200 must leave it finished with proof, checked at once. */
  async finish(label, route, body, method = "POST") {
    const res = await scenarioApi(route, method, body);
    if (res.status === 200) {
      finishes.push(label);
      const unfinished = unfinishedNow();
      if (unfinished) problems.push(`${label} answered 200 ${unfinished}`);
    }
    return res;
  },
};

/** What the disturbance removed, changed and wrote, read from the content of every file before and after it. */
function excuse(before, after) {
  const [had, has] = [countsOf(before), countsOf(after)];
  for (const [hash, count] of had) for (let i = has.get(hash) ?? 0; i < count; i++) ledger.removed.push(hash);
  for (const [file, hash] of before) {
    if (!after.has(file)) ledger.removedNames.add(path.basename(file));
    if (after.get(file) !== hash) ledger.touchedNames.add(path.basename(file));
  }
  for (const [file, hash] of after)
    if ((has.get(hash) ?? 0) > (had.get(hash) ?? 0) && !ledger.written.some((written) => written.hash === hash))
      ledger.written.push({ file, hash, stays: false });
}

// ---- the killed run ----
const killAt = opt.kill === "none" ? null : opt.kill;
if (!(await start(killAt, scenario.slow))) throw new Error("the start of the run to kill failed");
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
const moving = api(`/api/youtube/playlists/${SERENITY}/folder`, "PUT", { folder: c.target });
const during = scenario.during?.(r, moving);
const put = await moving;
await during;
r.put = put;
probing = false;
await probe;
const killed = await Promise.race([exited, delay(killAt ? 5000 : 0).then(() => null)]);
if (!killed) await stop();
const afterKill = snapshot(c);
listed = listedFiles(
  c,
  afterKill.move.find((row) => row.playlist_id === SERENITY),
);
r.listed = listed;

const untouched = inventory(dirs);
const beforeDisturb = hashes(dirs);
const { away = false } = (await scenario.disturb?.(r)) ?? {};
// A volume that is away hides its files and changes none; every other scenario leaves what the app may not delete.
if (!away) excuse(beforeDisturb, hashes(dirs));
const expected = away ? untouched : inventory(dirs);

// ---- the start that resumes the move, the scenario's actions on it, then two more starts ----
const starts = [];
const finishedLine = `Finished moving the folder ${c.source} to ${c.target}`;
async function up(label, killAt = null) {
  fs.appendFileSync(LOG, `\n==== START ${starts.length + 1} ${label} ====\n`);
  starts.push({ label, ok: await start(killAt), finished: false });
}
async function down() {
  if (starts.at(-1).ok) await stop();
  const log = fs.readFileSync(LOG, "utf8").split(`==== START ${starts.length} `)[1] ?? "";
  starts.at(-1).finished = log.includes(finishedLine);
  return snapshot(c);
}

// Taken only now, so the checks above could still read the folder.
if (r.denied) fs.chmodSync(r.denied.dir, 0o000);
await up("resume");
if (away) {
  // With its volume away the move must wait: nothing is recorded as moved and nothing is forgotten.
  const first = await down();
  if (listed.length > 0 && first.move.length !== 1) problems.push("the move's record went while its volume was away");
  if (starts.at(-1).finished) problems.push("claimed finished while the volume was away");
  if (!isDeepStrictEqual(first.videos, afterKill.videos)) problems.push("records changed while the volume was away");
  bringVolumeBack(c);
  await up("volume back");
}
const recordOf = (state) => state.move.find((row) => row.playlist_id === SERENITY) ?? null;
if (scenario.stops && !r.skipped) {
  const record = readDb((db) =>
    db.prepare("SELECT error FROM youtube_folder_moves WHERE playlist_id = ?").get(SERENITY),
  );
  if (!record?.error)
    problems.push(
      `the start after the kill did not stop the move: ${record ? "no reason recorded" : "no record left"}`,
    );
}
if (scenario.finishes && listed.length > 0) {
  const unfinished = unfinishedNow();
  if (unfinished) problems.push(`the start after the kill did not finish the move: it ended ${unfinished}`);
}
// The harness reads the denied folder for this one listing; the server, idle now, is asked nothing meanwhile.
const denied = r.denied;
if (denied) fs.chmodSync(denied.dir, denied.mode);
const beforeAct = inventory(dirs);
if (denied) fs.chmodSync(denied.dir, 0o000);
if (scenario.act && !r.skipped && starts.at(-1).ok) await scenario.act(r);
r.allow();
const madeByAct = inventory(dirs).filter((file) => !beforeAct.includes(file));
const settled = await down();
await up("again");
const again = await down();
await up("and again");
const last = await down();

// ---- checks ----
if (starts.some((s) => !s.ok)) problems.push("a start failed");
if (killAt && killed?.signal !== "SIGKILL") problems.push("the kill point never fired");
const finalInventory = inventory(dirs);
const lost = expected.filter((file) => !finalInventory.includes(file));
if (lost.length > 0) problems.push(`${lost.length} files gone from disk, such as ${lost[0]}`);
const extra = finalInventory.filter((file) => !expected.includes(file) && !madeByAct.includes(file));
if (extra.length > 0) problems.push(`${extra.length} files appeared, such as ${extra[0]}`);

// Every content the seed wrote is still somewhere below the roots, unless the scenario removed it.
const finalHashes = hashes(dirs);
const [had, has, removed] = [
  countsOf(seededHashes),
  countsOf(finalHashes),
  countsOf(new Map(ledger.removed.entries())),
];
const content = { checked: 0, lost: 0 };
for (const [hash, count] of had) {
  content.checked += count;
  const missing = count - (has.get(hash) ?? 0) - (removed.get(hash) ?? 0);
  if (missing <= 0) continue;
  content.lost += missing;
  const file = [...seededHashes].find(([, h]) => h === hash)[0];
  problems.push(`the content of ${path.relative(ROOT, file)} is nowhere below the roots`);
}
for (const { file, hash, stays } of ledger.written) {
  if (!has.has(hash)) problems.push(`the content the scenario wrote to ${path.relative(ROOT, file)} is gone`);
  else if (stays && finalHashes.get(file) !== hash)
    problems.push(`the file the scenario wrote is no longer at ${path.relative(ROOT, file)}`);
}

const record = recordOf(last);
const stopped = record !== null && record.error !== null;
if (record && !stopped) problems.push("a record of the move is left without a reason");
const heldIds = new Set(
  stopped
    ? (() => {
        try {
          return JSON.parse(record.move).videoIds ?? [];
        } catch {
          return [];
        }
      })()
    : [],
);
const unresolved = dangling(c, last).filter(
  (gone) => !ledger.removedNames.has(path.basename(gone.file)) && !(gone.video && heldIds.has(gone.video.video_id)),
);
if (unresolved.length > 0)
  problems.push(
    `${unresolved.length} stored paths name no file, such as ${unresolved[0].what} ${path.relative(ROOT, unresolved[0].file)}`,
  );
const rowsOf = (state) => state.videos.filter((video) => video.playlist_id === SERENITY);
if (stopped && recordOf(afterKill)?.phase === "moving" && !isDeepStrictEqual(rowsOf(last), rowsOf(afterKill)))
  problems.push("records were rewritten by a move that stopped");

const finished = starts.some((s) => s.finished) || finishes.length > 0;
const folder = last.playlists.find((playlist) => playlist.id === SERENITY)?.folder;
if (finished && listed.length === 0) problems.push("claimed finished with no record of a move");
if (finished && record) problems.push("claimed finished and kept the record");
if (!record && folder === c.target) {
  const left = listed.filter(notMovedAlone);
  if (left.length > 0)
    problems.push(
      `the move is over with ${left.length} listed files at an old path, such as ${path.relative(ROOT, left[0].old)}`,
    );
  const notThere = listed.filter(
    (file) =>
      !ledger.touchedNames.has(path.basename(file.name)) &&
      !(fs.existsSync(file.moved) && fs.statSync(file.moved).size === file.size),
  );
  if (notThere.length > 0)
    problems.push(
      `the move is over with ${notThere.length} listed files not at their new path, such as ${path.relative(ROOT, notThere[0].moved)}`,
    );
}
const forgotten =
  !record && listed.length > 0 && /Forgot the unfinished folder move/.test(fs.readFileSync(LOG, "utf8"));
if (!record && listed.length > 0 && !finished && !forgotten && folder === c.target)
  problems.push("the playlist names the new folder without the move being called finished");
for (const [name, state] of [
  ["one more start", again],
  ["a second more start", last],
]) {
  const changed = Object.keys(settled).filter((key) => !isDeepStrictEqual(settled[key], state[key]));
  if (changed.length > 0) problems.push(`${name} changed ${changed.join(", ")}`);
}

const outcome = stopped
  ? "stopped"
  : forgotten
    ? "forgotten"
    : finished
      ? finishes.some((label) => label.startsWith("Finish with"))
        ? "finished as found"
        : "finished"
      : listed.length > 0
        ? folder === c.target
          ? "moved"
          : "unchanged"
        : folder === c.target
          ? "moved before the kill"
          : "never recorded";
const result = {
  scenario: scenarioName,
  mode: opt.mode + (opt.nolinks ? "-nolinks" : ""),
  kill: opt.kill,
  na: r.skipped,
  put: put.status,
  signal: killed?.signal ?? null,
  phaseAtKill: recordOf(afterKill)?.phase ?? null,
  outcome,
  folder,
  files: listed.length || null,
  unresolved: unresolved.length,
  stoppedBecause: stopped ? record.error : null,
  content,
  putMs: Math.round(put.ms),
  planMs: plan && Math.round(plan.ms),
  planFiles: plan?.body && plan.body.media.files + (plan.body.notes?.files ?? 0) + plan.body.backups,
  maxHealthMs: Math.round(Math.max(0, ...gaps)),
  probes: gaps.length,
  calls,
  problems,
};
fs.writeFileSync(
  path.join(ROOT, "result.json"),
  JSON.stringify(
    {
      result,
      afterKill,
      settled,
      last,
      starts,
      ledger: {
        ...ledger,
        removedNames: [...ledger.removedNames],
        touchedNames: [...ledger.touchedNames],
        writtenAt: [...ledger.writtenAt],
      },
    },
    null,
    1,
  ),
);
console.log(JSON.stringify(result));
