import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

// config.ts, db.ts and logger.ts read these at import, so point them at a scratch folder first.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-test-connection-temperature-"));
process.env.CONFIG_DIR = path.join(scratch, "config");
process.env.DATA_DIR = path.join(scratch, "data");
process.env.MEDIA_DIR = path.join(scratch, "media");

const { default: express } = await import("express");
const { setSetting } = await import("../config.js");
const { registerModelsRoutes } = await import("./models.js");
const { streamable } = await import("../translator/streaming-chat-fixture.js");

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

const sentTemperatures: number[] = [];
const realFetch = globalThis.fetch;
const llmFetch = streamable((async (_input: string | URL | Request, init?: RequestInit) => {
  sentTemperatures.push((JSON.parse(String(init?.body)) as { temperature: number }).temperature);
  const body = {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: "test-model",
    choices: [{ index: 0, message: { role: "assistant", content: "你好" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch);
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  return url.startsWith("http://llm.test") ? llmFetch(input, init) : realFetch(input, init);
}) as typeof fetch;

const app = express();
app.use(express.json());
registerModelsRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");

after(() => {
  globalThis.fetch = realFetch;
  server.closeAllConnections();
  server.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

const CARD = { provider: "local", model: "test-model", endpoint: "http://llm.test/v1" };

/** Sends a Test and returns the temperature its request reached the model at. */
async function testedAt(body: Record<string, unknown>): Promise<number | undefined> {
  sentTemperatures.length = 0;
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/test-connection`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(((await res.json()) as { ok: boolean }).ok, true);
  return sentTemperatures.at(-1);
}

test("Test on a connection uses the temperature on its card, else the global one", async () => {
  setSetting("temperature", "0.7");

  assert.equal(await testedAt({ ...CARD, temperature: 1.2 }), 1.2);
  assert.equal(await testedAt(CARD), 0.7);
  assert.equal(await testedAt({ ...CARD, temperature: 5 }), 0.7, "a value outside 0 to 2 is not sent");
});

test("Test with no card uses the saved primary connection's temperature", async () => {
  setSetting("temperature", "0.7");
  setSetting("llm_connections", JSON.stringify([{ ...CARD, id: "anchor", temperature: 0.9 }]));
  setSetting("active_connection_id", "anchor");

  assert.equal(await testedAt({}), 0.9);
});
