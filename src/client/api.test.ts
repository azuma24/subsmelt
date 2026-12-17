import test from "node:test";
import assert from "node:assert/strict";
import {
  ApiError,
  attachmentName,
  fetchJSON,
  getSettings,
  getYoutubeNote,
  getYoutubeNotes,
  reviewJobNow,
  saveSettings,
} from "./api.js";

function jsonResponse(body: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

test("fetchJSON omits JSON content-type for bodyless GET requests and forwards abort signals", async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  let captured: RequestInit | undefined;
  globalThis.fetch = async (_input, init) => {
    captured = init;
    return jsonResponse({ ok: true });
  };

  try {
    const data = await getSettings({ signal: controller.signal });

    assert.deepEqual(data, { ok: true });
    assert.equal(captured?.signal, controller.signal);
    assert.equal(new Headers(captured?.headers).has("Content-Type"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchJSON sends JSON content-type when a request body is present", async () => {
  const originalFetch = globalThis.fetch;
  let captured: RequestInit | undefined;
  globalThis.fetch = async (_input, init) => {
    captured = init;
    return jsonResponse({ ok: true });
  };

  try {
    await saveSettings({ model: "tiny" });

    assert.equal(new Headers(captured?.headers).get("Content-Type"), "application/json");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Review now asks for the mode the owner confirmed", async () => {
  const originalFetch = globalThis.fetch;
  const sent: [string, RequestInit | undefined][] = [];
  globalThis.fetch = async (input, init) => {
    sent.push([String(input), init]);
    return jsonResponse({ ok: true, mode: "flag" });
  };

  try {
    await reviewJobNow(7, "flag");
    await reviewJobNow(7, "fix");

    assert.deepEqual(
      sent.map(([url, init]) => [url, init?.method, init?.body]),
      [
        ["/api/jobs/7/review", "POST", '{"mode":"flag"}'],
        ["/api/jobs/7/review", "POST", '{"mode":"fix"}'],
      ],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchJSON throws ApiError with HTTP status and safe server message", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => jsonResponse({ error: "Bad settings" }, { status: 422 });

  try {
    await assert.rejects(
      fetchJSON("/settings"),
      (error) => error instanceof ApiError && error.status === 422 && error.message === "Bad settings",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("YouTube note queries encode filters and page offsets; detail encodes the video ID", async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    return jsonResponse({
      notes: [],
      total: 0,
      health: { path: "/notes", exists: true, writable: true, blocked: false },
    });
  };
  try {
    await getYoutubeNotes({ query: "title & text", playlistId: "PL /", state: "blocked", limit: 30, offset: 30 });
    await getYoutubeNote("id /?");
    const url = new URL(urls[0], "http://localhost");
    assert.equal(url.pathname, "/api/youtube/notes");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      query: "title & text",
      playlistId: "PL /",
      state: "blocked",
      limit: "30",
      offset: "30",
    });
    assert.equal(urls[1], "/api/youtube/notes/id%20%2F%3F");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a download name falls back to the plain filename when the UTF-8 one is malformed", () => {
  assert.equal(attachmentName(`attachment; filename="Show.fra.srt"; filename*=UTF-8''%E0%A4%A`), "Show.fra.srt");
  assert.equal(attachmentName(`attachment; filename="x.srt"; filename*=UTF-8''%E5%AE%81's.srt`), "宁's.srt");
});
