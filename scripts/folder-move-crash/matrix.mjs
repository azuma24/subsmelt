// Runs the folder-move crash matrix: every scenario at every kill point of a whole-folder move, a
// shared-folder move, and a shared-folder move on a disk without second names (files move by rename).
// Each cell is one run.mjs.
// Usage: node scripts/folder-move-crash/matrix.mjs [--app=<built app>] [--build] [--out=<dir>] [--jobs=6]
//          [--only=<text in the cell's name>]
//        node scripts/folder-move-crash/matrix.mjs --perf            times moves of 2,000, 4,000 and 8,000 files
// Without --app it builds into <out>/app; --build rebuilds the given one. Exits 1 when any run reports a
// problem. Results are kept as <out>/results.jsonl.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildApp } from "./build-app.mjs";
import { scenarios } from "./scenarios.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const opt = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const [key, value = "1"] = arg.replace(/^--/, "").split("=");
    return [key, value];
  }),
);
const OUT = path.resolve(opt.out ?? fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-move-crash-")));
const APP = path.resolve(opt.app ?? path.join(OUT, "app"));
const FIRST_PORT = 3460;

// A whole-folder move makes one rename per tree. A shared-folder move of 20 videos lists 101 files and
// gives each its new name (link) before it takes the old one away (unlink); without links, one rename each.
const KILLS = {
  whole: ["after_intent", "rename:1", "rename:2", "rename:3", "in_tx", "after_commit", "before_clear"],
  split: [
    "after_intent",
    "link:1",
    "unlink:1",
    "link:50",
    "unlink:50",
    "link:101",
    "unlink:101",
    "in_tx",
    "after_commit",
    "before_clear",
  ],
  "split-nolinks": ["after_intent", "rename:1", "rename:50", "rename:101", "in_tx", "after_commit", "before_clear"],
};

const cellName = (run) => `${run.scenario}-${run.mode}${run.nolinks ? "-nolinks" : ""}-${run.kill.replace(":", "")}`;
const crashRuns = () =>
  Object.entries(scenarios).flatMap(([scenario, { kills: own }]) =>
    Object.entries(own ?? KILLS).flatMap(([mode, kills]) =>
      kills.map((kill) => ({
        scenario,
        mode: mode.replace("-nolinks", ""),
        ...(mode.endsWith("-nolinks") ? { nolinks: 1 } : {}),
        kill,
        videos: 20,
      })),
    ),
  );
const perfRuns = () =>
  [400, 800, 1600].flatMap((videos) =>
    ["split", "whole"].map((mode) => ({ scenario: "untouched", mode, kill: "none", videos, plan: 1 })),
  );

const argsOf = (run, root, port) => [
  path.join(HERE, "run.mjs"),
  `--app=${APP}`,
  `--root=${root}`,
  `--port=${port}`,
  ...Object.entries(run).map(([key, value]) => `--${key}=${value}`),
];

async function runAll(runs, jobs) {
  const results = [];
  let next = 0;
  const lane = async (slot) => {
    while (next < runs.length) {
      const run = runs[next++];
      const name = cellName(run);
      const args = argsOf(run, path.join(OUT, "runs", name), FIRST_PORT + slot);
      const result = await promisify(execFile)(process.execPath, args, { maxBuffer: 1 << 26 }).then(
        ({ stdout }) => JSON.parse(stdout.trim().split("\n").at(-1)),
        (error) => ({
          ...run,
          mode: `${run.mode}${run.nolinks ? "-nolinks" : ""}`,
          outcome: "harness failed",
          problems: [String(error.stderr || error.message).slice(-400)],
        }),
      );
      results.push({ name, repro: `node ${args.map((arg) => JSON.stringify(arg)).join(" ")}`, ...result });
      process.stderr.write(result.na ? "-" : result.problems.length > 0 ? "X" : ".");
    }
  };
  await Promise.all(Array.from({ length: jobs }, (_, slot) => lane(slot)));
  process.stderr.write("\n");
  return results;
}

const verdict = (result) => (result.problems.length > 0 ? "fail" : result.na ? "n/a" : "pass");
const mark = { pass: ".", fail: "X", "n/a": "-" };

function tally(results, keyOf) {
  const counts = {};
  for (const result of results) {
    const key = keyOf(result);
    counts[key] ??= { pass: 0, fail: 0, "n/a": 0 };
    counts[key][verdict(result)]++;
  }
  return counts;
}

function report(results) {
  console.log(`build: ${fs.readFileSync(path.join(APP, "source.txt"), "utf8").trim()} (${APP})\n`);
  const byCell = new Map(results.map((result) => [`${result.scenario}|${result.mode}|${result.kill}`, result]));
  const width = Math.max(...Object.keys(scenarios).map((name) => name.length)) + 2;
  console.log("Each mark is one kill point, in the order listed under its mode: . pass, X fail, - not applicable\n");
  for (const [mode, kills] of Object.entries(KILLS)) console.log(`${mode.padEnd(14)} ${kills.join("  ")}`);
  console.log("");
  console.log(
    `${"scenario".padEnd(width)}${Object.keys(KILLS)
      .map((mode) => mode.padEnd(16))
      .join("")}`,
  );
  const own = Object.keys(scenarios).filter((scenario) => scenarios[scenario].kills);
  for (const scenario of Object.keys(scenarios).filter((name) => !own.includes(name))) {
    const row = Object.entries(KILLS).map(([mode, kills]) =>
      kills
        .map((kill) => {
          const result = byCell.get(`${scenario}|${mode}|${kill}`);
          return result ? mark[verdict(result)] : " ";
        })
        .join("")
        .padEnd(16),
    );
    console.log(`${scenario.padEnd(width)}${row.join("")}`);
  }
  if (own.length > 0) console.log("\nscenarios with kill points of their own");
  for (const scenario of own)
    for (const [mode, kills] of Object.entries(scenarios[scenario].kills)) {
      const marks = kills.map((kill) => {
        const result = byCell.get(`${scenario}|${mode}|${kill}`);
        return `${kill} ${result ? mark[verdict(result)] : " "}`;
      });
      console.log(`${scenario.padEnd(width)}${mode.padEnd(16)}${marks.join("  ")}`);
    }
  for (const [title, keyOf] of [
    ["by scenario", (result) => result.scenario],
    ["by mode", (result) => result.mode],
    ["by kill point", (result) => `${result.mode} ${result.kill}`],
  ]) {
    console.log(`\n${title}`);
    for (const [key, counts] of Object.entries(tally(results, keyOf)))
      console.log(`  ${key.padEnd(width + 6)} pass ${counts.pass}, fail ${counts.fail}, n/a ${counts["n/a"]}`);
  }
  const outcomes = tally(results, (result) => result.outcome);
  console.log(
    `\noutcomes: ${Object.entries(outcomes)
      .map(([outcome, c]) => `${outcome} ${c.pass + c.fail + c["n/a"]}`)
      .join(", ")}`,
  );
  const checked = results.filter((result) => result.content);
  const hashes = checked.reduce((sum, result) => sum + result.content.checked, 0);
  const lost = checked.reduce((sum, result) => sum + result.content.lost, 0);
  console.log(`content hashes: ${checked.length} runs checked, ${hashes} hashes checked, ${lost} hashes lost`);
  const total = tally(results, () => "all").all ?? { pass: 0, fail: 0, "n/a": 0 };
  console.log(`\n${results.length} runs: ${total.pass} pass, ${total.fail} fail, ${total["n/a"]} not applicable`);
  for (const result of results.filter((r) => r.problems.length > 0)) {
    console.log(`\n  ${result.name}: ${result.problems.join("; ")}`);
    console.log(`    ${result.repro}`);
  }
  return total.fail;
}

if (!opt.app || opt.build) buildApp(APP);
const wanted = (opt.perf ? perfRuns() : crashRuns()).filter((run) => !opt.only || cellName(run).includes(opt.only));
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
