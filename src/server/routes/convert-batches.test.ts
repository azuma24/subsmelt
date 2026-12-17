import "../scratch-state.fixtures.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-convert-route-test-"));
process.env.CONVERT_BATCH_DIR = root;
const { registerConvertBatchRoutes } = await import("./convert-batches.js");
const file = (name = "a.srt") => ({ name, content: "1\n00:00:01,000 --> 00:00:02,000\nHi\n", skip: false });
const request = (files = [file()]) => ({ files, targetFormat: "vtt", translate: false });

test("HTTP route returns promptly, survives dropped client and restricts output to completed files", async () => {
  const { default: express } = await import("express");
  const app = express();
  app.use(express.json());
  registerConvertBatchRoutes(app);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No listener");
    const base = `http://127.0.0.1:${address.port}/api/convert/batches`;
    const response = await fetch(base, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request()),
    });
    assert.equal(response.status, 202);
    const { id } = (await response.json()) as { id: string };
    const listing = (await (await fetch(base)).json()) as { batches: { id: string }[] };
    assert.ok(listing.batches.some((entry) => entry.id === id));
    assert.equal(JSON.stringify(listing).includes(file().content), false);
    assert.equal((await fetch(`${base}/${id}/files/999`)).status, 404);
    // The POST response is gone; a new request still sees server-owned progress/output.
    for (let i = 0; i < 100; i++) {
      const status = (await (await fetch(`${base}/${id}`)).json()) as { status: string; files: unknown[] };
      assert.equal(JSON.stringify(status).includes(file().content), false);
      if (status.status === "done") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const result = await fetch(`${base}/${id}/files/0`);
    assert.equal(result.status, 200);
    assert.match(await result.text(), /WEBVTT/);
    assert.equal((await fetch(`${base}/..%2F..%2Fetc%2Fpasswd`)).status, 404);
    assert.equal((await fetch(`${base}/${id}/cancel`, { method: "POST" })).status, 409, "a finished batch");
    assert.equal((await fetch(`${base}/00000000-0000-4000-8000-000000000000/cancel`, { method: "POST" })).status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test.after(() => fs.rmSync(root, { recursive: true, force: true }));
