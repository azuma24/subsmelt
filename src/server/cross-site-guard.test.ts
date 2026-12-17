import { after, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import http from "node:http";
import express from "express";
import { crossSiteGuard, createIngressGuard } from "./cross-site-guard.js";

const app = express();
app.use(crossSiteGuard);
let forced = 0;
app.post("/api/jobs/force-all", (_req, res) => {
  forced += 1;
  res.json({ ok: true });
});
app.get("/api/jobs", (_req, res) => res.json({ jobs: [] }));
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
after(() => server.close());
const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;

const forceAll = (headers: Record<string, string>) =>
  fetch(`http://${host}/api/jobs/force-all`, { method: "POST", headers });

test("a bodyless POST another site fires from the browser is refused and does nothing", async () => {
  const before = forced;
  const viaFetchMetadata = await forceAll({ origin: "https://evil.example", "sec-fetch-site": "cross-site" });
  const viaOriginOnly = await forceAll({ origin: "https://evil.example" });
  const fromSiblingPort = await forceAll({ origin: "http://127.0.0.1:9999", "sec-fetch-site": "same-site" });
  const fromSandbox = await forceAll({ origin: "null" });

  assert.deepEqual(
    [viaFetchMetadata.status, viaOriginOnly.status, fromSiblingPort.status, fromSandbox.status],
    [403, 403, 403, 403],
  );
  assert.match((await viaOriginOnly.json()).error, /Cross-site request blocked/);
  assert.equal(forced, before);
});

test("the UI's own requests, a typed URL, and scripts without an Origin go through", async () => {
  const before = forced;
  const responses = [
    await forceAll({ origin: `http://${host}`, "sec-fetch-site": "same-origin" }),
    await forceAll({ origin: `http://${host}` }),
    await forceAll({ "sec-fetch-site": "none" }),
    await forceAll({}),
    // Behind a proxy that rewrites Host, the browser's host arrives in X-Forwarded-Host.
    await forceAll({ origin: "https://subs.home.lan", "x-forwarded-host": "subs.home.lan" }),
  ];
  assert.deepEqual(
    responses.map((r) => r.status),
    [200, 200, 200, 200, 200],
  );
  assert.equal(forced, before + 5);
});

test("reads stay open to any origin, since CORS already keeps their responses private", async () => {
  const res = await fetch(`http://${host}/api/jobs`, {
    headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
  });
  assert.equal(res.status, 200);
});

async function listenBehindIngressGuard(env: NodeJS.ProcessEnv) {
  const guarded = express();
  guarded.use(createIngressGuard(env));
  guarded.use((_req, res) => res.send("private"));
  const listener = guarded.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = (listener.address() as AddressInfo).port;
  const send = (host: string, method = "GET", forwarded?: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          method,
          headers: { host, ...(forwarded ? { "x-forwarded-host": forwarded } : {}) },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            body += chunk;
          });
          res.on("end", () => resolve({ status: res.statusCode!, body }));
        },
      );
      req.on("error", reject);
      req.end();
    });
  return { port, send, close: () => listener.close() };
}

test("without an allow-list, IP addresses and localhost pass and any other host name is refused", async () => {
  const guarded = await listenBehindIngressGuard({});
  try {
    for (const host of [
      "192.168.1.10:3000",
      "192.168.1.10",
      `127.0.0.1:${guarded.port}`,
      "[::1]:3000",
      "[fe80::1]",
      "localhost",
      "LOCALHOST:3000",
    ]) {
      assert.equal((await guarded.send(host)).status, 200, host);
    }
    for (const host of [
      "evil.example:3000",
      "evil.example",
      "subs.home.lan:3000",
      "localhost.evil.example",
      "127.0.0.1.evil.example:3000",
      "1.2.3",
    ]) {
      const refused = await guarded.send(host);
      assert.equal(refused.status, 403, host);
      assert.match(JSON.parse(refused.body).error, /SUBSMELT_ALLOWED_HOSTS/);
    }
  } finally {
    guarded.close();
  }
});

test("a host name passes once it is listed, and then the list alone decides", async () => {
  const guarded = await listenBehindIngressGuard({ SUBSMELT_ALLOWED_HOSTS: "subs.home.lan:3000" });
  try {
    assert.equal((await guarded.send("subs.home.lan:3000")).status, 200);
    assert.equal((await guarded.send("192.168.1.10:3000")).status, 403);
    assert.equal((await guarded.send("evil.example:3000")).status, 403);
  } finally {
    guarded.close();
  }
});

test("the ingress allow-list checks reads and writes by Host, never a forwarded host", async () => {
  const guarded = await listenBehindIngressGuard({ SUBSMELT_ALLOWED_HOSTS: "subs.example, [::1]:3000" });
  const request = async (host: string, method = "GET", forwarded?: string) =>
    (await guarded.send(host, method, forwarded)).status;
  try {
    assert.equal(await request("evil.example", "GET", "subs.example"), 403);
    assert.equal(await request("subs.example"), 200);
    assert.equal(await request("subs.example", "POST"), 200);
    assert.equal(await request("[::1]:3000"), 200);
  } finally {
    guarded.close();
  }
});

test("ingress configuration fails closed on malformed or incomplete settings", () => {
  for (const env of [
    { SUBSMELT_ALLOWED_HOSTS: "" },
    { SUBSMELT_ALLOWED_HOSTS: "*.example" },
    { SUBSMELT_ALLOWED_HOSTS: "." },
    { SUBSMELT_ALLOWED_HOSTS: "foo..example" },
    { SUBSMELT_ALLOWED_HOSTS: "-bad.example" },
    { SUBSMELT_ALLOWED_HOSTS: "[::1]:65536" },
    { SUBSMELT_ALLOWED_HOSTS: "[not-ip]:3000" },
  ])
    assert.throws(() => createIngressGuard(env));
});

test("the removed Basic authentication variables stop startup instead of being ignored", () => {
  assert.throws(() => createIngressGuard({ SUBSMELT_BASIC_USER: "me" }), /SUBSMELT_BASIC_USER.*no longer supported/);
  assert.throws(() => createIngressGuard({ SUBSMELT_BASIC_PASSWORD: "pw" }), /no longer supported/);
});
