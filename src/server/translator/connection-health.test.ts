import "../scratch-state.fixtures.js";
import test from "node:test";
import assert from "node:assert/strict";
import {
  CONNECTION_TIMEOUT_LIMIT,
  OFFLINE_ATTEMPTS,
  connectionModelsUrl,
  createConnectionHealth,
} from "./connection-health.js";
import { isTransportFailure } from "./ai-client.js";
import type { ResolvedConnection } from "../connections.js";

function conn(id: string, overrides: Partial<ResolvedConnection> = {}): ResolvedConnection {
  return {
    id,
    label: id,
    apiKey: "",
    apiHost: "http://localhost:1234/v1",
    model: "test-model",
    ...overrides,
  } as ResolvedConnection;
}

const noDelay = async () => {};
const okResponse = () => new Response("{}", { status: 200 });

test("only transport stalls count toward the breaker", () => {
  // Both phrasings occur: ai-client says "timeout", the transcription client
  // says "timed out". Matching only one left the breaker dead for the common case.
  assert.equal(isTransportFailure(new Error("Request timed out after 300s")), true);
  assert.equal(isTransportFailure(new Error("Request timeout after 300000ms")), true);
  assert.equal(isTransportFailure(new Error("network error")), true);
  assert.equal(isTransportFailure(new Error("fetch failed")), true);
  assert.equal(isTransportFailure(new Error("connect ECONNREFUSED 127.0.0.1:8000")), true);
  // The model returning junk is not the endpoint being down.
  assert.equal(isTransportFailure(new Error("did not match schema")), false);
  assert.equal(isTransportFailure(new Error("401 Unauthorized")), false);
});

test("a connection is dropped after the timeout limit and reported once", () => {
  const dropped: Array<{ id: string; label: string; error: string }> = [];
  const unavailable: string[] = [];
  const health = createConnectionHealth({
    onConnectionDropped: (info) => dropped.push(info),
    onConnectionUnavailable: (info) => unavailable.push(info.error),
  });
  const target = conn("flaky");

  for (let i = 0; i < CONNECTION_TIMEOUT_LIMIT - 1; i++) {
    health.noteFailure(target, new Error("timeout"));
    assert.equal(health.isDisabled("flaky"), false, "must not drop before the limit");
  }

  health.noteFailure(target, new Error("timeout"));
  assert.equal(health.isDisabled("flaky"), true);

  // Further failures must not re-announce it.
  health.noteFailure(target, new Error("timeout"));
  assert.deepEqual(dropped, [
    { id: "flaky", label: "flaky", error: "3 timeouts in a row — skipping for the rest of this job" },
  ]);
  // The per-job breaker is not an outage: the queue removes an unavailable
  // connection for the whole run, and this one only for this job.
  assert.deepEqual(unavailable, []);
});

test("a success between timeouts keeps a slow but answering connection", () => {
  const health = createConnectionHealth();
  const target = conn("slow");
  const timeOut = () => health.noteFailure(target, new Error("Request timeout: no output for 300000ms"));

  timeOut();
  timeOut();
  health.noteSuccess(target);
  timeOut();
  timeOut();
  assert.equal(health.isDisabled("slow"), false, "four timeouts, never three in a row");

  timeOut();
  assert.equal(health.isDisabled("slow"), true, "three in a row");
});

test("a dropped connection stays dropped for the job after a late success", () => {
  const health = createConnectionHealth();
  const target = conn("gone");
  for (let i = 0; i < CONNECTION_TIMEOUT_LIMIT; i++) health.noteFailure(target, new Error("timeout"));

  health.noteSuccess(target);
  assert.equal(health.isDisabled("gone"), true);
  assert.deepEqual(health.live([target]), []);
});

test("schema failures never drop a connection, however many there are", () => {
  const health = createConnectionHealth();
  const target = conn("picky");
  for (let i = 0; i < 10; i++) health.noteFailure(target, new Error("did not match schema"));
  assert.equal(health.isDisabled("picky"), false);
});

test("live() filters out dropped connections and preserves order", () => {
  const health = createConnectionHealth();
  const a = conn("a");
  const b = conn("b");
  const c = conn("c");
  for (let i = 0; i < CONNECTION_TIMEOUT_LIMIT; i++) health.noteFailure(b, new Error("timeout"));

  assert.deepEqual(
    health.live([a, b, c]).map((x) => x.id),
    ["a", "c"],
  );
});

test("availability is probed once, then cached for the job", async () => {
  let calls = 0;
  const health = createConnectionHealth({
    fetchImpl: async () => {
      calls += 1;
      return okResponse();
    },
    delayImpl: noDelay,
  });
  const target = conn("probe-once");

  await health.ensureReady(target);
  await health.ensureReady(target);

  assert.equal(calls, 1);
});

test("an unreachable connection is retried, then marked unavailable", async () => {
  const events: string[] = [];
  let calls = 0;
  const health = createConnectionHealth({
    fetchImpl: async () => {
      calls += 1;
      throw new Error("ECONNREFUSED");
    },
    delayImpl: noDelay,
    onConnectionUnavailable: (info) => events.push(info.error),
  });
  const target = conn("down");

  await assert.rejects(() => health.ensureReady(target), /Connection unavailable after 5 attempts/);
  assert.equal(calls, OFFLINE_ATTEMPTS);
  assert.equal(events.length, 1);
  // The engine's all-offline guard reads this: without it, a job whose every
  // connection is down finishes "successfully" with source text passed through.
  assert.equal(health.isUnavailable("down"), true);

  // A second call fails immediately without probing again.
  await assert.rejects(() => health.ensureReady(target), /marked unavailable/);
  assert.equal(calls, OFFLINE_ATTEMPTS, "must not re-probe a known-dead connection");
});

test("a reachable connection is never marked unavailable", async () => {
  const health = createConnectionHealth({ fetchImpl: async () => okResponse(), delayImpl: noDelay });
  await health.ensureReady(conn("up"));
  assert.equal(health.isUnavailable("up"), false);
});

test("cloud SDK providers skip the probe entirely", async () => {
  let calls = 0;
  const health = createConnectionHealth({
    fetchImpl: async () => {
      calls += 1;
      return okResponse();
    },
  });

  await health.ensureReady(conn("cloud", { provider: "openai" as ResolvedConnection["provider"] }));

  assert.equal(calls, 0);
  assert.equal(connectionModelsUrl(conn("cloud", { provider: "openai" as ResolvedConnection["provider"] })), null);
});

test("models URL is derived from the API host", () => {
  assert.equal(connectionModelsUrl(conn("a")), "http://localhost:1234/v1/models");
  assert.equal(connectionModelsUrl(conn("b", { apiHost: "http://host:8000/v1/" })), "http://host:8000/v1/models");
  assert.equal(connectionModelsUrl(conn("c", { apiHost: "not a url" })), null);
});

test("withConnection releases the lock even when the work throws", async () => {
  let released = 0;
  const health = createConnectionHealth({
    fetchImpl: async () => okResponse(),
    delayImpl: noDelay,
    acquireConnection: async () => () => {
      released += 1;
    },
  });

  const value = await health.withConnection(conn("ok"), async () => "done");
  assert.equal(value, "done");
  assert.equal(released, 1);

  await assert.rejects(
    () =>
      health.withConnection(conn("ok"), async () => {
        throw new Error("boom");
      }),
    /boom/,
  );
  assert.equal(released, 2);
});

test("reserved connections are not re-acquired", async () => {
  let acquired = 0;
  const health = createConnectionHealth({
    fetchImpl: async () => okResponse(),
    reservedConnectionIds: ["mine"],
    acquireConnection: async () => {
      acquired += 1;
      return () => {};
    },
  });

  await health.withConnection(conn("mine"), async () => null);
  assert.equal(acquired, 0, "the caller already holds this lock");

  await health.withConnection(conn("other"), async () => null);
  assert.equal(acquired, 1);
});

test("an aborted job stops probing immediately", async () => {
  const controller = new AbortController();
  controller.abort();
  const health = createConnectionHealth({
    abortSignal: controller.signal,
    fetchImpl: async () => {
      throw new Error("should not be called");
    },
    delayImpl: noDelay,
  });

  await assert.rejects(() => health.ensureReady(conn("stopped")), /STOP_REQUESTED/);
});

const probeTarget: ResolvedConnection = {
  id: "a",
  label: "A",
  apiKey: "",
  apiHost: "http://a.test/v1",
  model: "m",
};

test("a stop ends an availability probe stuck on a silent host, without marking it down", async () => {
  const controller = new AbortController();
  const health = createConnectionHealth({
    abortSignal: controller.signal,
    fetchImpl: ((_url: string, init: RequestInit) =>
      new Promise((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      })) as unknown as typeof fetch,
  });
  const probing = health.ensureReady(probeTarget);
  controller.abort("stop_requested");
  await assert.rejects(probing, /^Error: STOP_REQUESTED$/);
  assert.equal(health.isUnavailable("a"), false);
});

test("a cancel ends the wait between availability probes and keeps its identity", async () => {
  const controller = new AbortController();
  const health = createConnectionHealth({
    abortSignal: controller.signal,
    fetchImpl: (() => Promise.reject(new Error("fetch failed"))) as unknown as typeof fetch,
    delayImpl: () => {
      controller.abort(new Error("JOB_CANCELLED"));
      return new Promise(() => {});
    },
  });
  await assert.rejects(health.ensureReady(probeTarget), /^Error: JOB_CANCELLED$/);
});

test("a probe still failing cannot take down a connection another probe verified", async () => {
  let firstFailed: () => void = () => {};
  const failing = new Promise<void>((resolve) => {
    firstFailed = resolve;
  });
  let calls = 0;
  const health = createConnectionHealth({
    fetchImpl: (() => {
      calls += 1;
      if (calls === 1) {
        firstFailed();
        return Promise.reject(new Error("fetch failed"));
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    }) as unknown as typeof fetch,
    delayImpl: () => new Promise((r) => setTimeout(r, 5)),
  });
  const stale = health.ensureReady(probeTarget);
  await failing;
  await health.ensureReady(probeTarget);
  await stale;
  assert.equal(health.isUnavailable("a"), false);
  await health.ensureReady(probeTarget);
  assert.equal(calls, 2);
});

test("probes of one dead host report it down once", async () => {
  const reported: string[] = [];
  const health = createConnectionHealth({
    fetchImpl: (() => Promise.reject(new Error("fetch failed"))) as unknown as typeof fetch,
    delayImpl: () => Promise.resolve(),
    onConnectionUnavailable: ({ id }) => reported.push(id),
  });
  const results = await Promise.allSettled([1, 2, 3].map(() => health.ensureReady(probeTarget)));
  assert.deepEqual(
    results.map((r) => r.status),
    ["rejected", "rejected", "rejected"],
  );
  assert.deepEqual(reported, ["a"]);
});
