// Runs the folder-move crash matrix: every kill point of a whole-folder and a shared-folder move,
// crossed with every condition the disk can be in at the next start. Each cell is one run.mjs.
// Usage: node scripts/folder-move-crash/matrix.mjs [--out=<dir>] [--jobs=6] [--only=<text in the run name>]
//        node scripts/folder-move-crash/matrix.mjs --perf            times moves of 2,000, 4,000 and 8,000 files
// Exits 1 when any run reports a problem. Results are kept as <out>/results.jsonl.
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { conditions } from "./conditions.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const opt = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const [key, value = "1"] = arg.replace(/^--/, "").split("=");
    return [key, value];
  }),
);
const OUT = path.resolve(opt.out ?? fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-move-crash-")));
const APP = path.join(OUT, "app");
const FIRST_PORT = 3460;

function buildApp() {
  fs.rmSync(APP, { recursive: true, force: true });
  fs.mkdirSync(path.join(APP, "src/server/youtube"), { recursive: true });
  execFileSync("npx", ["tsc", "-p", "tsconfig.server.build.json", "--outDir", path.join(APP, "dist")], {
    cwd: REPO,
    stdio: "inherit",
  });
  fs.copyFileSync(path.join(REPO, "package.json"), path.join(APP, "package.json"));
  fs.copyFileSync(
    path.join(REPO, "src/server/youtube/fake-yt-dlp.mjs"),
    path.join(APP, "src/server/youtube/fake-yt-dlp.mjs"),
  );
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(APP, "node_modules"));
}

// A whole-folder move makes one rename per tree; a shared-folder move of 20 videos about a hundred.
const KILLS = {
  whole: ["after_intent", "renames:1", "renames:2", "in_tx", "after_commit", "before_clear"],
  split: ["after_intent", "renames:1", "renames:40", "renames:95", "in_tx", "after_commit", "before_clear"],
};

const crashRuns = () =>
  Object.entries(KILLS).flatMap(([mode, kills]) =>
    kills.flatMap((kill) => Object.keys(conditions).map((condition) => ({ mode, kill, condition, videos: 20 }))),
  );
const perfRuns = () =>
  [400, 800, 1600].flatMap((videos) =>
    ["split", "whole"].map((mode) => ({ mode, kill: "none", condition: "untouched", videos, plan: 1 })),
  );

async function runAll(runs, jobs) {
  const results = [];
  let next = 0;
  const lane = async (slot) => {
    while (next < runs.length) {
      const run = runs[next++];
      const name = `${run.mode}-${run.kill.replace(":", "")}-${run.condition}-${run.videos}`;
      const args = [
        path.join(HERE, "run.mjs"),
        `--app=${APP}`,
        `--root=${path.join(OUT, "runs", name)}`,
        `--port=${FIRST_PORT + slot}`,
      ];
      for (const [key, value] of Object.entries(run)) args.push(`--${key}=${value}`);
      const result = await promisify(execFile)(process.execPath, args, { maxBuffer: 1 << 26 }).then(
        ({ stdout }) => JSON.parse(stdout.trim().split("\n").at(-1)),
        (error) => ({
          ...run,
          outcome: "harness failed",
          problems: [String(error.stderr || error.message).slice(-400)],
        }),
      );
      results.push({ name, ...result });
      process.stderr.write(result.problems.length > 0 ? "X" : ".");
    }
  };
  await Promise.all(Array.from({ length: jobs }, (_, slot) => lane(slot)));
  process.stderr.write("\n");
  return results;
}

function report(results) {
  const outcomes = {};
  for (const { mode, kill, outcome } of results) {
    const key = `${mode.padEnd(6)}${kill.padEnd(14)}`;
    outcomes[key] ??= {};
    outcomes[key][outcome] = (outcomes[key][outcome] ?? 0) + 1;
  }
  for (const [key, counts] of Object.entries(outcomes))
    console.log(
      key,
      Object.entries(counts)
        .map(([outcome, runs]) => `${outcome} ${runs}`)
        .join(", "),
    );
  const byCondition = {};
  for (const { condition, outcome } of results) {
    byCondition[condition] ??= {};
    byCondition[condition][outcome] = (byCondition[condition][outcome] ?? 0) + 1;
  }
  console.log("");
  for (const [condition, counts] of Object.entries(byCondition))
    console.log(
      condition.padEnd(30),
      Object.entries(counts)
        .map(([outcome, runs]) => `${outcome} ${runs}`)
        .join(", "),
    );
  const bad = results.filter((result) => result.problems.length > 0);
  console.log(`\n${results.length} runs, ${results.length - bad.length} without a problem, ${bad.length} with`);
  for (const result of bad) console.log(`  ${result.name}: ${result.problems.join("; ")}`);
  return bad.length;
}

buildApp();
const wanted = (opt.perf ? perfRuns() : crashRuns()).filter(
  (run) => !opt.only || JSON.stringify(run).includes(opt.only),
);
// Timings are taken one run at a time, so no run waits on another's disk work.
const results = await runAll(wanted, opt.perf ? 1 : Number(opt.jobs ?? 6));
fs.writeFileSync(path.join(OUT, "results.jsonl"), results.map((result) => JSON.stringify(result)).join("\n") + "\n");
if (opt.perf)
  for (const r of results)
    console.log(
      `${r.mode.padEnd(6)} ${String(r.planFiles).padStart(5)} files  preview ${r.planMs} ms  move ${r.putMs} ms  longest health check ${r.maxHealthMs} ms over ${r.probes} checks  ${r.problems.join("; ")}`,
    );
const bad = opt.perf ? results.filter((r) => r.problems.length > 0).length : report(results);
console.log(`results: ${path.join(OUT, "results.jsonl")}`);
process.exit(bad > 0 ? 1 : 0);
