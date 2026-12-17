import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyFailureReason, downloadFailureCause, subtitleFailureCause, videoFailure } from "./failure-cause.js";
import type { VideoRow } from "./store.js";

const MEDIA = "YouTube/Serenity/Harbour talk [aaaaaaaaaaa].m4a";

test("a reason stored before causes were recorded is classified by its text", () => {
  const cases: [string | null, string][] = [
    ["fetch failed", "backend_unreachable"],
    ["connect ECONNREFUSED 192.0.2.10:8001", "backend_unreachable"],
    ["read ECONNRESET", "backend_unreachable"],
    ["getaddrinfo ENOTFOUND whisper.invalid", "backend_unreachable"],
    [`ENOENT: no such file or directory, stat '/media/${MEDIA}'`, "media_missing"],
    [`No subtitle found beside ${MEDIA}`, "no_transcript"],
    ["The Whisper backend went away 3 times while transcribing this video: HTTP 504", "backend_lost"],
    ["Transcription backend returned HTTP 500", "transcription_failed"],
    ["Transcription stream ended without a result", "transcription_failed"],
    // An LLM that cannot be reached fails the translation, not the Whisper step.
    ["Translation to Japanese failed: fetch failed", "translation_failed"],
    ["ERROR: [youtube] aaaaaaaaaaa: Requested format is not available. Use --list-formats", "download_format"],
    ["ERROR: [youtube] aaaaaaaaaaa: Private video. Sign in if you've been granted access", "download_unavailable"],
    [
      "ERROR: [youtube] aaaaaaaaaaa: Video unavailable. This video has been removed by the uploader",
      "download_unavailable",
    ],
    [
      "ERROR: [youtube] aaaaaaaaaaa: Sign in to confirm your age. This video may be inappropriate for some users.",
      "download_restricted",
    ],
    [
      "ERROR: [youtube] aaaaaaaaaaa: Video unavailable. The uploader has not made this video available in your country",
      "download_restricted",
    ],
    ["ERROR: [youtube] aaaaaaaaaaa: Join this channel to get access to members-only content", "download_restricted"],
    ["ERROR: [youtube] aaaaaaaaaaa: HTTP Error 429: Too Many Requests", "download_rate_limited"],
    ["ERROR: [youtube] aaaaaaaaaaa: Sign in to confirm you're not a bot", "download_rate_limited"],
    ["ERROR: Postprocessing: Conversion failed!", "download_failed"],
    ["Download timed out after 30 minutes", "download_failed"],
    ["yt-dlp finished without writing a media file", "download_failed"],
    ["The YouTube download folder is not inside the media folder", "download_folder"],
    ["Something nobody has seen before", "unknown"],
    [null, "unknown"],
  ];
  assert.deepEqual(
    cases.map(([reason]) => [reason, classifyFailureReason(reason)]),
    cases,
  );
});

const row = (over: Partial<VideoRow>) => ({
  status: "failed" as const,
  reason: null,
  attempts: 0,
  media_path: null,
  failure_cause: null,
  ...over,
});

test("a failed video gives its recorded cause, else the one its text and step show", () => {
  assert.equal(videoFailure(row({ failure_cause: "media_missing", reason: "fetch failed" })), "media_missing");
  assert.equal(videoFailure(row({ reason: "fetch failed", media_path: MEDIA, attempts: 4 })), "backend_unreachable");
  // Nothing was downloaded, so an unknown message came from the download step.
  assert.equal(videoFailure(row({ reason: "Something odd" })), "download_failed");
  assert.equal(videoFailure(row({ reason: "Something odd", media_path: MEDIA })), "unknown");
  // A cause a later version wrote and this one does not know reads from the text.
  assert.equal(videoFailure(row({ failure_cause: "future_cause", reason: "fetch failed" })), "backend_unreachable");
});

test("a video that tries again on its own keeps the cause of its last failure; any other has none", () => {
  const retrying = { reason: "fetch failed", attempts: 2, failure_cause: "backend_unreachable" };
  assert.equal(videoFailure(row({ ...retrying, status: "transcribing" })), "backend_unreachable");
  assert.equal(videoFailure(row({ ...retrying, status: "queued" })), "backend_unreachable");
  assert.equal(videoFailure(row({ status: "transcribing", reason: "fetch failed", attempts: 2 })), null);
  assert.equal(videoFailure(row({ ...retrying, status: "queued", attempts: 0 })), null);
  assert.equal(videoFailure(row({ ...retrying, status: "done" })), null);
});

test("a subtitle step failure is read from the error first, and a missing media file wins over the message", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-failure-cause-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const media = path.join(dir, "talk.m4a");
  fs.writeFileSync(media, "");
  const refused = new TypeError("fetch failed", {
    cause: Object.assign(new Error("connect ECONNREFUSED 192.0.2.10:8001"), { code: "ECONNREFUSED" }),
  });

  assert.equal(subtitleFailureCause(refused, media), "backend_unreachable");
  assert.equal(
    subtitleFailureCause(new Error("Transcription backend returned HTTP 500"), media),
    "transcription_failed",
  );
  assert.equal(subtitleFailureCause(new Error("EACCES: permission denied"), media), "unknown");
  assert.equal(subtitleFailureCause(refused, path.join(dir, "gone.m4a")), "media_missing");
});

test("a download failure stays a download failure whatever its message says", () => {
  assert.equal(downloadFailureCause("ERROR: Postprocessing: Conversion failed!"), "download_failed");
  assert.equal(downloadFailureCause("Something odd"), "download_failed");
  assert.equal(downloadFailureCause("fetch failed"), "download_failed");
  assert.equal(
    downloadFailureCause("ERROR: [youtube] aaaaaaaaaaa: Sign in to confirm your age. This video may be inappropriate"),
    "download_restricted",
  );
});
