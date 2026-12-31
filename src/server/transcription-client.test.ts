import "./scratch-state.fixtures.js";
import test from "node:test";
import assert from "node:assert/strict";
import {
  assertMediaPathAllowed,
  buildTranscriptionRequest,
  normalizeTranscriptionBackendUrl,
  localTranscriptionOutputPath,
  transcribePostActionValues,
  transcribeTimeoutSeconds,
  type TranscriptionOutputFormat,
} from "./transcription-client.js";

test("assertMediaPathAllowed accepts files under the media root", () => {
  assert.equal(assertMediaPathAllowed("/media/anime/Episode 01.mkv", "/media"), "/media/anime/Episode 01.mkv");
});

test("assertMediaPathAllowed rejects paths outside the media root", () => {
  assert.throws(() => assertMediaPathAllowed("/etc/passwd", "/media"), /outside media directory/);
  assert.throws(() => assertMediaPathAllowed("/media-not-really/video.mkv", "/media"), /outside media directory/);
});

test("normalizeTranscriptionBackendUrl trims trailing slashes", () => {
  assert.equal(normalizeTranscriptionBackendUrl("http://whisper-backend:8001///"), "http://whisper-backend:8001");
});

test("a request carries the model, language and device from Settings, and fixed output, precision, VAD and cue limits", () => {
  const request = buildTranscriptionRequest({
    videoPath: "/media/anime/Episode 01.mkv",
    mediaDir: "/media",
    settings: {
      transcription_model: "base",
      transcription_device: "cuda",
      transcription_language: "ja",
    },
    postAction: "transcribe_and_translate",
  });

  assert.deepEqual(request, {
    output_format: "srt",
    model: "base",
    language: "ja",
    device: "cuda",
    compute_type: "int8",
    use_vad: true,
    post_action: "transcribe_and_translate",
    subtitle_quality: { max_line_length: 42, max_subtitle_duration: 6 },
    chinese_script: "zh-TW",
  });
});

test("a retry replays the output format and precision its attempt ran with", () => {
  const request = buildTranscriptionRequest({
    videoPath: "/media/anime/Episode 01.mkv",
    mediaDir: "/media",
    settings: { transcription_model: "base" },
    outputFormat: "vtt",
    overrides: { compute_type: "float16" },
  });
  assert.equal(request.output_format, "vtt");
  assert.equal(request.compute_type, "float16");
});

test("the request timeout is 30 minutes, and longer for media that plays longer", () => {
  assert.equal(transcribeTimeoutSeconds(undefined), 1800);
  assert.equal(transcribeTimeoutSeconds(600), 1800);
  assert.equal(transcribeTimeoutSeconds(3 * 3600), 13_500);
});

test("buildTranscriptionRequest rejects a source path outside the media root", () => {
  assert.throws(
    () =>
      buildTranscriptionRequest({
        videoPath: "/other-share/anime/Episode 04.mkv",
        mediaDir: "/media",
        settings: {},
      }),
    /outside media directory/,
  );
});

test("localTranscriptionOutputPath mirrors backend language suffix output naming", () => {
  assert.equal(
    localTranscriptionOutputPath("/media/anime/Episode 07.mkv", "ja", "vtt"),
    "/media/anime/Episode 07.ja.vtt",
  );
  assert.equal(
    localTranscriptionOutputPath("/media/anime/Episode 07.mkv", "auto", "srt"),
    "/media/anime/Episode 07.srt",
  );
});

test("buildTranscriptionRequest rejects a language that would reshape the subtitle output path", () => {
  assert.throws(
    () =>
      buildTranscriptionRequest({
        videoPath: "/media/anime/Episode 09.mkv",
        mediaDir: "/media",
        settings: {},
        overrides: { language: "../x" },
      }),
    { message: "Unsupported transcription language: ../x" },
  );
});

test("buildTranscriptionRequest rejects an output format outside srt/vtt/txt/ass", () => {
  assert.throws(
    () =>
      buildTranscriptionRequest({
        videoPath: "/media/anime/Episode 09.mkv",
        mediaDir: "/media",
        settings: {},
        outputFormat: "srt/../../evil" as TranscriptionOutputFormat,
      }),
    { message: "Unsupported transcription output format: srt/../../evil" },
  );
});

test("a valid language and output format still name the subtitle next to the video", () => {
  const request = buildTranscriptionRequest({
    videoPath: "/media/anime/Episode 09.mkv",
    mediaDir: "/media",
    settings: {},
    outputFormat: "srt",
    overrides: { language: "en" },
  });

  assert.equal(
    localTranscriptionOutputPath("/media/anime/Episode 09.mkv", request.language, request.output_format),
    "/media/anime/Episode 09.en.srt",
  );
});

test("a language with a region subtag names the subtitle with that tag", () => {
  const request = buildTranscriptionRequest({
    videoPath: "/media/drama/Episode 01.mkv",
    mediaDir: "/media",
    settings: {},
    outputFormat: "srt",
    overrides: { language: "zh-TW" },
  });

  assert.equal(
    localTranscriptionOutputPath("/media/drama/Episode 01.mkv", request.language, request.output_format),
    "/media/drama/Episode 01.zh-TW.srt",
  );
});

test("transcribe post action values remain restricted", () => {
  assert.deepEqual(transcribePostActionValues, ["transcribe_only", "transcribe_and_translate"]);
});

test("buildTranscriptionRequest normalizes 3-letter ISO codes to the short form", () => {
  // A saved setting can carry "kor" (the form translation tasks use); the
  // backend catalog and faster-whisper only accept "ko".
  const request = buildTranscriptionRequest({
    videoPath: "/media/korean drama ep1.mkv",
    mediaDir: "/media",
    settings: {
      transcription_model: "small",
      transcription_language: "kor",
    },
    postAction: "transcribe_only",
  });
  assert.equal(request.language, "ko");

  // 2-letter, region-bearing and unknown 3-letter codes pass through untouched.
  const ko = buildTranscriptionRequest({
    videoPath: "/media/korean drama ep1.mkv",
    mediaDir: "/media",
    settings: { transcription_model: "small", transcription_language: "ko" },
    postAction: "transcribe_only",
  });
  assert.equal(ko.language, "ko");
  const zhTw = buildTranscriptionRequest({
    videoPath: "/media/korean drama ep1.mkv",
    mediaDir: "/media",
    settings: { transcription_model: "small", transcription_language: "zh-TW" },
    postAction: "transcribe_only",
  });
  assert.equal(zhTw.language, "zh-TW");
  const yue = buildTranscriptionRequest({
    videoPath: "/media/korean drama ep1.mkv",
    mediaDir: "/media",
    settings: { transcription_model: "small", transcription_language: "yue" },
    postAction: "transcribe_only",
  });
  assert.equal(yue.language, "yue");
});
