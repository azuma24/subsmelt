import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { crossSiteGuard } from "../cross-site-guard.js";

// config.ts and logger.ts create and load their folders at import, so point
// them at a scratch folder first.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-models-"));
process.env.CONFIG_DIR = path.join(scratch, "config");
process.env.DATA_DIR = path.join(scratch, "data");
const { setSettings } = await import("../config.js");
const { registerModelsRoutes } = await import("./models.js");

function recordFetches(t: TestContext): { url: string; headers: unknown }[] {
  const calls: { url: string; headers: unknown }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: init?.headers });
    return Response.json({ data: [{ id: "m1" }] });
  });
  return calls;
}

test("legacy model discovery blocks cross-site GET and HEAD before contacting a provider", async (t) => {
  setSettings({
    llm_connections: JSON.stringify([
      { id: "c2", provider: "local", apiKey: "sk-c2", model: "m1", endpoint: "http://lan:8080/v1" },
    ]),
  });
  const app = express();
  app.use(crossSiteGuard);
  registerModelsRoutes(app);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = globalThis.fetch;
  const calls = recordFetches(t);
  const models = `${base}/api/models?endpoint=${encodeURIComponent("http://lan:8080/v1")}&connectionId=c2`;

  assert.equal((await request(models, { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await request(models, { method: "HEAD", headers: { origin: "https://other.example" } })).status, 403);
  assert.equal((await request(models, { headers: { referer: "https://other.example/models" } })).status, 403);
  assert.equal((await request(models)).status, 403);
  assert.equal((await request(models, { headers: { "sec-fetch-site": "none" } })).status, 403);
  assert.deepEqual(calls, []);

  for (const [name, value] of [
    ["x-subsmelt-client", "cli"],
    ["sec-fetch-site", "same-origin"],
    ["referer", `${base}/settings`],
  ]) {
    const response = await request(models, { headers: { [name]: value } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { models: ["m1"], provider: "local" });
  }
  assert.deepEqual(
    calls,
    Array.from({ length: 3 }, () => ({
      url: "http://lan:8080/v1/models",
      headers: { Authorization: "Bearer sk-c2" },
    })),
  );
});

const ANSWERS: Record<string, () => Response | Promise<Response>> = {
  "https://api.openai.com/v1/models": () =>
    Response.json({
      data: ["gpt-4o", "davinci", "o4-mini", "o1-mini", "gpt-3.5", "o3", "whisper"].map((id) => ({ id })),
    }),
  "https://api.anthropic.com/v1/models": () => Response.json({ data: [{ id: "claude-b" }, { id: "claude-a" }] }),
  "https://generativelanguage.googleapis.com/v1beta/models?key=gk&pageSize=100": () =>
    Response.json({ models: [{ name: "models/gemini-2" }, { name: "models/embedding" }, { name: "models/gemini-1" }] }),
  "http://serenity.lan/v1/models": () => Response.json({ data: ["zeta", "alpha", { name: "named" }, { other: 1 }] }),
  "http://refused.lan/v1/models": () => new Response("nope", { status: 502 }),
  "http://garbled.lan/v1/models": () => new Response("not json", { status: 200 }),
  "http://down.lan/v1/models": () => Promise.reject(new TypeError("fetch failed")),
  "http://stalled.lan/v1/models": () => Promise.reject(new DOMException("aborted", "AbortError")),
};

test("the model list answers each provider's models, or the status and error the route has always sent", async (t) => {
  setSettings({ llm_connections: "[]" });
  const app = express();
  app.use(express.json());
  registerModelsRoutes(app);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.startsWith(base)) return request(url, init);
    return ANSWERS[url]();
  });
  const ask = async (body: object) => {
    const res = await request(`${base}/api/models`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return [res.status, await res.json()];
  };

  assert.deepEqual(await ask({ provider: "openai", key: "sk" }), [
    200,
    { models: ["gpt-3.5", "gpt-4o", "o1-mini", "o3", "o4-mini"], provider: "openai" },
  ]);
  assert.deepEqual(await ask({ provider: "anthropic", key: "ak" }), [
    200,
    { models: ["claude-a", "claude-b"], provider: "anthropic" },
  ]);
  assert.deepEqual(await ask({ provider: "gemini", key: "gk" }), [
    200,
    { models: ["gemini-1", "gemini-2"], provider: "gemini" },
  ]);
  assert.deepEqual(await ask({ endpoint: "http://serenity.lan/v1/" }), [
    200,
    { models: ["zeta", "alpha", "named"], provider: "local" },
  ]);

  assert.deepEqual(await ask({ provider: "openai" }), [400, { error: "No OpenAI API key configured" }]);
  assert.deepEqual(await ask({ provider: "anthropic" }), [400, { error: "No Anthropic API key configured" }]);
  assert.deepEqual(await ask({ provider: "gemini" }), [400, { error: "No Gemini API key configured" }]);
  assert.deepEqual(await ask({ endpoint: "ftp://serenity.lan" }), [
    400,
    { error: "Invalid endpoint: must be an http(s) URL" },
  ]);

  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.startsWith(base)) return request(url, init);
    return url.startsWith("https://") ? new Response("{}", { status: 401 }) : ANSWERS[url]();
  });
  assert.deepEqual(await ask({ provider: "openai", key: "bad" }), [401, { error: "OpenAI returned 401" }]);
  assert.deepEqual(await ask({ provider: "anthropic", key: "bad" }), [401, { error: "Anthropic returned 401" }]);
  assert.deepEqual(await ask({ provider: "gemini", key: "bad" }), [401, { error: "Gemini returned 401" }]);
  assert.deepEqual(await ask({ endpoint: "http://refused.lan/v1" }), [502, { error: "LLM returned 502" }]);
  assert.deepEqual(await ask({ endpoint: "http://down.lan/v1" }), [500, { error: "fetch failed" }]);
  assert.deepEqual(await ask({ endpoint: "http://stalled.lan/v1" }), [
    500,
    { error: "LLM model list timed out after 10s" },
  ]);
  const [garbledStatus, garbled] = await ask({ endpoint: "http://garbled.lan/v1" });
  assert.equal(garbledStatus, 500);
  assert.match(garbled.error, /JSON/);
});
