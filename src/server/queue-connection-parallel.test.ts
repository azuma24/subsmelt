import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  addJob,
  chatCompletion,
  config,
  db,
  queue,
  splitSrt,
  useConnections,
  useSplitFetch,
  waitFor,
} from "./queue-split-harness.js";

interface Host {
  id: string;
  endpoint: string;
  parallelChunks?: number;
}

const SERENITY: Host = { id: "serenity", endpoint: "http://serenity.test/v1" };
const ANCHOR: Host = { id: "anchor", endpoint: "http://anchor.test/v1" };

function useHosts(mode: string, hosts: Host[]) {
  useConnections(
    mode,
    hosts.map((host, order) => ({ ...host, label: host.id, provider: "local", model: "m", order })),
  );
  config.setSetting("disable_tool_calls", "1");
  config.setSetting("chunk_size", "1");
  config.setSetting("parallel_chunks", "2");
}

/** Answers every chunk after a short hold and records the most chunk requests each host had in flight at once. */
function usePeakPerHost(t: { after(fn: () => void): void }, refuse: (host: string) => boolean = () => false) {
  const inFlight = new Map<string, number>();
  const peak = new Map<string, number>();
  useSplitFetch(t, async (info) => {
    if (refuse(info.host)) return Promise.reject(new Error("ECONNREFUSED"));
    if (info.kind === "analysis") return chatCompletion("Summary.");
    const now = (inFlight.get(info.host) ?? 0) + 1;
    inFlight.set(info.host, now);
    peak.set(info.host, Math.max(peak.get(info.host) ?? 0, now));
    await new Promise((r) => setTimeout(r, 40));
    inFlight.set(info.host, (inFlight.get(info.host) ?? 1) - 1);
    return chatCompletion(JSON.stringify(info.lines.map((l) => `Z-${l}`)));
  });
  return peak;
}

async function runJobs(jobs: number[]) {
  const run = queue.processQueue();
  try {
    await waitFor(
      () => jobs.every((job) => ["done", "error"].includes(db.getJob(job)?.status ?? "")),
      "the jobs to settle",
      20_000,
    );
    await run;
    for (const job of jobs) assert.equal(db.getJob(job)?.status, "done", db.getJob(job)?.error ?? "");
  } finally {
    queue.requestStop();
    await run;
    config.setSetting("llm_split_file", "0");
    config.setSetting("chunk_size", "");
    config.setSetting("parallel_chunks", "");
    for (const job of jobs) db.deleteJob(job);
  }
}

function jobWithCues(cues: number): number {
  const job = addJob({ srtExists: true, outputExists: false });
  fs.writeFileSync(db.getJob(job)!.srt_path, splitSrt(cues), "utf8");
  return job;
}

test("a single-connection job sends its connection's own parallel chunks, not the global value", async (t) => {
  useHosts("single", [{ ...SERENITY, parallelChunks: 5 }]);
  config.setSetting("active_connection_id", SERENITY.id);
  const peak = usePeakPerHost(t);
  await runJobs([jobWithCues(30)]);
  assert.equal(peak.get("serenity.test"), 5);
});

test("a connection without its own value uses the global parallel chunks", async (t) => {
  useHosts("single", [SERENITY]);
  config.setSetting("active_connection_id", SERENITY.id);
  const peak = usePeakPerHost(t);
  await runJobs([jobWithCues(30)]);
  assert.equal(peak.get("serenity.test"), 2);
});

test("in parallel mode each connection's file runs at that connection's parallel chunks", async (t) => {
  useHosts("parallel", [
    { ...SERENITY, parallelChunks: 3 },
    { ...ANCHOR, parallelChunks: 6 },
  ]);
  const peak = usePeakPerHost(t);
  await runJobs([jobWithCues(40), jobWithCues(40)]);
  assert.deepEqual([peak.get("serenity.test"), peak.get("anchor.test")], [3, 6]);
});

test("split mode holds each server to its connection's parallel chunks", async (t) => {
  useHosts("parallel", [
    { ...SERENITY, parallelChunks: 1 },
    { ...ANCHOR, parallelChunks: 5 },
  ]);
  config.setSetting("llm_split_file", "1");
  const peak = usePeakPerHost(t);
  await runJobs([jobWithCues(60)]);
  assert.deepEqual([peak.get("serenity.test"), peak.get("anchor.test")], [1, 5]);
});

test("chunks that fall back to another connection are held to the fallback's parallel chunks", async (t) => {
  useHosts("fallback", [
    { ...SERENITY, parallelChunks: 6 },
    { ...ANCHOR, parallelChunks: 2 },
  ]);
  const peak = usePeakPerHost(t, (host) => host === "serenity.test");
  await runJobs([jobWithCues(40)]);
  assert.equal(peak.get("anchor.test"), 2);
});
