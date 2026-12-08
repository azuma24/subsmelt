import test from "node:test";
import assert from "node:assert/strict";
import { copyText } from "./clipboard.js";

test("copyText reports success when navigator clipboard writes", async () => {
  const calls: string[] = [];
  const clipboard = {
    writeText: async (text: string) => {
      calls.push(text);
    },
  };

  const result = await copyText("hello", { clipboard });

  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["hello"]);
});

test("copyText reports a failure instead of throwing when clipboard rejects", async () => {
  const clipboard = {
    writeText: async () => {
      throw new Error("permission denied");
    },
  };

  const result = await copyText("hello", { clipboard });

  assert.equal(result.ok, false);
  assert.ok(result.error);
  assert.match(result.error, /permission denied/);
});

test("copyText reports a failure when no clipboard is available", async () => {
  const result = await copyText("hello", { clipboard: undefined });

  assert.equal(result.ok, false);
  assert.ok(result.error);
  assert.match(result.error, /clipboard unavailable/i);
});

test("copyText falls back to the selection copy where the page has no clipboard API, as on plain HTTP", async () => {
  const copied: string[] = [];
  const fallback = (text: string) => {
    copied.push(text);
    return true;
  };

  const result = await copyText("curl", { clipboard: undefined, fallback });

  assert.deepEqual(result, { ok: true });
  assert.deepEqual(copied, ["curl"]);
});

test("copyText falls back to the selection copy when the clipboard API refuses", async () => {
  const clipboard = {
    writeText: async () => {
      throw new Error("permission denied");
    },
  };

  assert.deepEqual(await copyText("curl", { clipboard, fallback: () => true }), { ok: true });
  assert.equal((await copyText("curl", { clipboard, fallback: () => false })).ok, false);
});
