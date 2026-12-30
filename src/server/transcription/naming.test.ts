import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

// config.ts and transcription-history.ts read these at import, so point them at a scratch folder first.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-naming-"));
const mediaDir = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = mediaDir;
fs.mkdirSync(path.join(mediaDir, "show"), { recursive: true });
fs.mkdirSync(process.env.DATA_DIR, { recursive: true });

const { getAllSettings } = await import("../config.js");
const { embeddedVideoIdentity } = await import("../embedded-subtitles.js");
const { runTranscriptionAttempt } = await import("./runtime.js");
const { transcriptionHistory } = await import("../transcription-history.js");
const { contentSha, transcriptMark } = await import("../transcript-marks.js");
const { recordCleanup, cleanupRecord } = await import("../cleanup-records.js");

after(() => fs.rmSync(root, { recursive: true, force: true }));

/** An upload backend: it returns the transcript as content and reports `detected`. */
async function uploadBackend(
  detected: string,
  beforeRespond?: () => void,
  transcript = "1\n00:00:01,000 --> 00:00:02,000\nhello\n",
) {
  const server = http.createServer(async (req, res) => {
    if (req.url === "/health") return res.end(JSON.stringify({ ok: true }));
    for await (const _ of req) {
      /* drain the upload */
    }
    beforeRespond?.();
    const result = {
      type: "result",
      ok: true,
      content: transcript,
      language: detected,
      segments: 1,
    };
    res.writeHead(200, { "Content-Type": "application/x-ndjson" }).end(`${JSON.stringify(result)}\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function settingsFor(url: string, language = "auto"): Record<string, string> {
  return {
    ...getAllSettings(),
    transcription_enabled: "1",
    transcription_backend_url: url,
    transcription_audio_only_upload: "0",
    transcription_model: "small",
    transcription_language: language,
  };
}

test("an auto-detected transcript is named with the language it was detected as", async () => {
  const video = path.join(mediaDir, "show", "Talk.mkv");
  fs.writeFileSync(video, "video");
  const run = await runTranscriptionAttempt({
    videoPath: video,
    postAction: "transcribe_only",
    settings: settingsFor(await uploadBackend("en")),
  });

  assert.equal(run.outputPath, path.join(mediaDir, "show", "Talk.eng.srt"));
  assert.ok(fs.existsSync(run.outputPath));
  assert.ok(!fs.existsSync(path.join(mediaDir, "show", "Talk.srt")));
  assert.equal(transcriptionHistory.get(run.attemptId)?.outputPath, run.outputPath);
});

test("a detected language is written with its three-letter code, never a two-letter or locale form", async () => {
  const video = path.join(mediaDir, "show", "Seoul.mkv");
  fs.writeFileSync(video, "video");
  const run = await runTranscriptionAttempt({
    videoPath: video,
    postAction: "transcribe_only",
    settings: settingsFor(await uploadBackend("ko-KR")),
  });
  assert.equal(path.basename(run.outputPath), "Seoul.kor.srt");
});

test("an existing subtitle in the detected language is never overwritten: the transcript keeps its plain name", async () => {
  const video = path.join(mediaDir, "show", "Kept.mkv");
  fs.writeFileSync(video, "video");
  fs.writeFileSync(path.join(mediaDir, "show", "Kept.eng.srt"), "the user's own subtitle");
  const run = await runTranscriptionAttempt({
    videoPath: video,
    postAction: "transcribe_only",
    settings: settingsFor(await uploadBackend("en")),
  });

  assert.equal(run.outputPath, path.join(mediaDir, "show", "Kept.srt"));
  assert.equal(fs.readFileSync(path.join(mediaDir, "show", "Kept.eng.srt"), "utf8"), "the user's own subtitle");
});

test("both names and the existing cleanup survive a fallback collision during recognition", async () => {
  const video = path.join(mediaDir, "show", "Both.mkv");
  const named = path.join(mediaDir, "show", "Both.eng.srt");
  const plain = path.join(mediaDir, "show", "Both.srt");
  fs.writeFileSync(video, "video");
  fs.writeFileSync(named, "existing English");
  const url = await uploadBackend("en", () => {
    fs.writeFileSync(plain, "existing fallback");
    recordCleanup(plain, 1, [{ index: 1, before: "existing", after: "existing fallback" }]);
  });
  await assert.rejects(
    runTranscriptionAttempt({ videoPath: video, postAction: "transcribe_only", settings: settingsFor(url) }),
    /Both\.srt is already there/,
  );
  assert.equal(fs.readFileSync(named, "utf8"), "existing English");
  assert.equal(fs.readFileSync(plain, "utf8"), "existing fallback");
  assert.equal(cleanupRecord(plain)?.edits[0].after, "existing fallback");
});

for (const links of [true, false]) {
  test(`a competing writer wins a last-moment transcript race with hard links ${links ? "on" : "off"}`, async (t) => {
    const video = path.join(mediaDir, "show", `Race ${links}.mkv`);
    const target = path.join(mediaDir, "show", `Race ${links}.eng.srt`);
    fs.writeFileSync(video, "video");
    const link = fs.promises.link;
    t.mock.method(fs.promises, "link", async (from: string, to: string) => {
      fs.writeFileSync(to, "won the race", { flag: "wx" });
      if (!links) throw Object.assign(new Error("No hard links"), { code: "ENOTSUP" });
      return link(from, to);
    });
    const settings = settingsFor(await uploadBackend("en"));
    await assert.rejects(
      runTranscriptionAttempt({ videoPath: video, postAction: "transcribe_only", settings }),
      /already there/,
    );
    assert.equal(fs.readFileSync(target, "utf8"), "won the race");
    assert.ok(!fs.readdirSync(path.dirname(video)).some((name) => name.startsWith(".subsmelt-import-")));
  });
}

test("an ordinary transcript can be created on a share without hard links", async (t) => {
  const video = path.join(mediaDir, "show", "Share.mkv");
  fs.writeFileSync(video, "video");
  t.mock.method(fs.promises, "link", async () => {
    throw Object.assign(new Error("No hard links"), { code: "EPERM" });
  });
  const settings = settingsFor(await uploadBackend("en"));
  const run = await runTranscriptionAttempt({ videoPath: video, postAction: "transcribe_only", settings });
  assert.match(fs.readFileSync(run.outputPath, "utf8"), /hello/);
});

test("a transcript with a set language is named with its three-letter code", async () => {
  const video = path.join(mediaDir, "show", "Fixed.mkv");
  fs.writeFileSync(video, "video");
  const run = await runTranscriptionAttempt({
    videoPath: video,
    postAction: "transcribe_only",
    settings: settingsFor(await uploadBackend("en"), "en"),
  });
  assert.equal(path.basename(run.outputPath), "Fixed.eng.srt");
  assert.ok(!fs.existsSync(path.join(mediaDir, "show", "Fixed.en.srt")));
});

test("a confirmed overwrite replaces the transcript already there under the standard name", async () => {
  const video = path.join(mediaDir, "show", "Redo.mkv");
  fs.writeFileSync(video, "video");
  fs.writeFileSync(path.join(mediaDir, "show", "Redo.eng.srt"), "the old transcript");
  const run = await runTranscriptionAttempt({
    videoPath: video,
    postAction: "transcribe_only",
    overwrite: true,
    settings: settingsFor(await uploadBackend("en")),
  });

  assert.equal(run.outputPath, path.join(mediaDir, "show", "Redo.eng.srt"));
  assert.match(fs.readFileSync(run.outputPath, "utf8"), /hello/);
  assert.ok(!fs.existsSync(path.join(mediaDir, "show", "Redo.srt")), "no duplicate left beside it");
});

test("a detected language that is not a plain code never reaches the file name", async () => {
  const video = path.join(mediaDir, "show", "Evil.mkv");
  fs.writeFileSync(video, "video");
  const settings = settingsFor(await uploadBackend("x/../../evil"));
  const run = await runTranscriptionAttempt({ videoPath: video, postAction: "transcribe_only", settings });

  assert.equal(run.outputPath, path.join(mediaDir, "show", "Evil.srt"));
  assert.ok(!fs.existsSync(path.join(mediaDir, "evil.srt")));
  assert.ok(!fs.existsSync(path.join(root, "evil.srt")));
});

test("a run cancelled before it reached the backend never holds translation back", async () => {
  const { setSetting } = await import("../config.js");
  const { currentTranslationGate } = await import("../gpu-gate.js");
  setSetting("gpu_shared", "1");
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests += 1;
    res.writeHead(500).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const video = path.join(mediaDir, "show", "Gone.mkv");
  fs.writeFileSync(video, "video");
  const caller = new AbortController();
  caller.abort();
  try {
    await assert.rejects(
      runTranscriptionAttempt({
        videoPath: video,
        postAction: "transcribe_only",
        settings: { ...settingsFor(url), gpu_shared: "1" },
        signal: caller.signal,
      }),
    );
    assert.equal(requests, 0);
    assert.equal(currentTranslationGate().open, true);
  } finally {
    setSetting("gpu_shared", "0");
    server.close();
  }
});

test("unattended upload leaves captions that arrive during recognition in place", async () => {
  const video = path.join(mediaDir, "show", "Intake upload.mkv");
  const original = path.join(mediaDir, "show", "Intake upload.fra.srt");
  fs.writeFileSync(video, "video");
  const { revision } = await embeddedVideoIdentity(video);
  const url = await uploadBackend("en", () => fs.writeFileSync(original, "the new sidecar"));
  await assert.rejects(
    runTranscriptionAttempt({
      videoPath: video,
      postAction: "transcribe_only",
      subtitleIntakeRevision: revision,
      settings: settingsFor(url),
    }),
    /subtitle appeared/i,
  );
  assert.equal(fs.readFileSync(original, "utf8"), "the new sidecar");
  assert.ok(!fs.existsSync(path.join(mediaDir, "show", "Intake upload.eng.srt")));
  assert.ok(!fs.readdirSync(path.dirname(video)).some((name) => name.startsWith(".subsmelt-import-")));
});

test("an unattended upload run refuses a video that changed during recognition, then publishes", async () => {
  let beforeResult: (() => void) | undefined;
  const url = await uploadBackend("en", () => beforeResult?.());
  const video = path.join(mediaDir, "show", "Intake changed.mkv");
  const subtitle = path.join(mediaDir, "show", "Intake changed.eng.srt");
  fs.writeFileSync(video, "video");
  const { revision } = await embeddedVideoIdentity(video);
  beforeResult = () => fs.writeFileSync(video, "replaced video");
  await assert.rejects(
    runTranscriptionAttempt({
      videoPath: video,
      postAction: "transcribe_only",
      subtitleIntakeRevision: revision,
      settings: settingsFor(url),
    }),
    /video changed/i,
  );
  assert.equal(fs.existsSync(subtitle), false);

  beforeResult = undefined;
  const { revision: replaced } = await embeddedVideoIdentity(video);
  const result = await runTranscriptionAttempt({
    videoPath: video,
    postAction: "transcribe_only",
    subtitleIntakeRevision: replaced,
    settings: settingsFor(url),
  });
  assert.equal(result.outputPath, subtitle);
  assert.match(fs.readFileSync(subtitle, "utf8"), /hello/);
});

test("a published transcript is marked as SubSmelt's own, with its corrections applied", async () => {
  const video = path.join(mediaDir, "show", "Marked.mkv");
  fs.writeFileSync(video, "video");
  const rule = {
    id: "hello",
    find: "hello",
    replace: "Hello",
    stage: "source",
    match: "word",
    caseSensitive: true,
    languages: [],
    enabled: true,
  };
  const rules = [{ id: "greeting", name: "Greeting", enabled: true, paths: [""], rules: [rule] }];
  const run = await runTranscriptionAttempt({
    videoPath: video,
    postAction: "transcribe_only",
    settings: { ...settingsFor(await uploadBackend("en")), correction_rule_sets: JSON.stringify(rules) },
  });

  const bytes = fs.readFileSync(run.outputPath);
  assert.match(bytes.toString("utf8"), /Hello/);
  assert.equal(transcriptMark(contentSha(bytes)), "transcribed");
});

test("detected Chinese wraps at a phrase boundary without changing speech, time or the stored fingerprint", async () => {
  const video = path.join(mediaDir, "show", "Chinese.mkv");
  fs.writeFileSync(video, "video");
  const line = "我們先去車站買票，然後一起搭火車回家吧";
  for (const outputFormat of ["srt", "vtt"] as const) {
    const header =
      outputFormat === "srt" ? "1\n00:00:01,000 --> 00:00:05,000\n" : "WEBVTT\n\n1\n00:00:01.000 --> 00:00:05.000\n";
    const run = await runTranscriptionAttempt({
      videoPath: video,
      postAction: "transcribe_only",
      outputFormat,
      settings: settingsFor(await uploadBackend("zh-TW", undefined, header + line + "\n")),
    });
    const bytes = fs.readFileSync(run.outputPath);
    assert.equal(bytes.toString().trim(), header + "我們先去車站買票，\n然後一起搭火車回家吧");
    assert.equal(transcriptMark(contentSha(bytes)), "transcribed");
  }
});
