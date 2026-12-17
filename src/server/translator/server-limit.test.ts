import "../scratch-state.fixtures.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readAdvertisedLimit } from "./server-limit.js";

/** A server answering only the given paths, and only to the given key when one is set. */
async function serverWith(t: { after(fn: () => void): void }, routes: Record<string, unknown>, key = "") {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? "");
    const body = routes[req.url ?? ""];
    if (key && req.headers.authorization !== `Bearer ${key}`) {
      res.writeHead(401).end();
      return;
    }
    if (body === undefined) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { apiHost: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
}

test("an SGLang server reports max_running_requests, read with the connection's key", async (t) => {
  const { apiHost } = await serverWith(
    t,
    { "/get_server_info": { max_running_requests: 32, internal_states: [{ max_running_requests: 32 }] } },
    "serenity-key",
  );
  assert.deepEqual(await readAdvertisedLimit({ apiHost, apiKey: "serenity-key" }), {
    limit: 32,
    source: "SGLang max_running_requests",
  });
  assert.equal(await readAdvertisedLimit({ apiHost, apiKey: "" }), null, "without the key the server says nothing");
});

test("an SGLang server that leaves the top-level value unset still reports its scheduler's", async (t) => {
  const { apiHost } = await serverWith(t, {
    "/get_server_info": { max_running_requests: null, internal_states: [{ max_running_requests: 48 }] },
  });
  assert.equal((await readAdvertisedLimit({ apiHost, apiKey: "" }))?.limit, 48);
});

test("a tensorfold server reports max_batch_size on /health", async (t) => {
  const { apiHost } = await serverWith(t, { "/health": { status: "ok", max_batch_size: 16 } });
  assert.deepEqual(await readAdvertisedLimit({ apiHost, apiKey: "" }), {
    limit: 16,
    source: "tensorfold max_batch_size",
  });
});

test("llama.cpp slots and a vLLM dev-mode config are read too", async (t) => {
  const llama = await serverWith(t, { "/props": { total_slots: 4 } });
  assert.equal((await readAdvertisedLimit({ apiHost: llama.apiHost, apiKey: "" }))?.limit, 4);
  const vllm = await serverWith(t, { "/server_info": { vllm_config: "model=m, max_num_seqs=256, seed=0" } });
  assert.equal((await readAdvertisedLimit({ apiHost: vllm.apiHost, apiKey: "" }))?.limit, 256);
});

test("a server that reports no limit, or a health check without one, gives none", async (t) => {
  const { apiHost } = await serverWith(t, { "/health": { status: "ok" }, "/v1/models": { data: [] } });
  assert.equal(await readAdvertisedLimit({ apiHost, apiKey: "" }), null);
  assert.equal(await readAdvertisedLimit({ apiHost: "http://127.0.0.1:9/v1", apiKey: "" }), null, "unreachable");
});

test("a cloud provider is never probed", async (t) => {
  const { apiHost, seen } = await serverWith(t, { "/health": { max_batch_size: 16 } });
  assert.equal(await readAdvertisedLimit({ apiHost, apiKey: "k", provider: "openai" }), null);
  assert.deepEqual(seen, []);
});
