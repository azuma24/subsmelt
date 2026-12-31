import test from "node:test";
import assert from "node:assert/strict";
import { renderPage, SeededError, type QuerySeed } from "../../test-render";
import { WhisperPage } from "./WhisperPage";

const emptyHistory: QuerySeed[number] = [["transcription-history", 20], { attempts: [] }];

test("with speech-to-text off the page explains why and links to Settings", () => {
  const page = renderPage(<WhisperPage />, [[["settings"], {}], emptyHistory]);

  assert.equal(page.headings[0], "Transcribe");
  assert.ok(page.text.includes("Speech-to-text is disabled."));
  assert.ok(page.links.includes("Open Settings"));
  assert.ok(page.text.includes("No transcription attempts yet."));
  assert.ok(!page.headings.includes("Transcribe library files"));
});

test("enabled without a backend URL warns instead of hiding the picker silently", () => {
  const page = renderPage(<WhisperPage />, [[["settings"], { transcription_enabled: "1" }], emptyHistory]);

  assert.ok(page.text.includes("Speech-to-text is on, but no backend URL is set."));
  assert.ok(page.links.includes("Open Settings"));
  assert.ok(!page.headings.includes("Run options"));
});

test("a configured backend shows run options and the library grouped by folder", () => {
  const page = renderPage(<WhisperPage />, [
    [
      ["settings"],
      { transcription_enabled: "1", transcription_backend_url: "http://whisper:8000", _media_dir: "/media" },
    ],
    [["whisper-models"], { models: [{ id: "small", downloaded: true }] }],
    [
      ["library"],
      {
        files: [
          {
            videoPath: "/media/Movies/Arrival (2016).mkv",
            videoName: "Arrival (2016).mkv",
            videoMtime: 1,
            subtitles: [],
          },
          { videoPath: "/media/Movies/Dune.mkv", videoName: "Dune.mkv", videoMtime: 2, subtitles: [] },
        ],
        newJobs: 0,
        totalSubtitles: 0,
      },
    ],
    emptyHistory,
  ]);

  assert.deepEqual(page.headings, [
    "Transcribe",
    "Run options",
    "When subtitles are missing",
    "Transcribe library files",
    "Recent transcriptions",
  ]);
  assert.ok(page.text.includes("Auto-transcribe"));
  assert.ok(page.buttons.includes("Movies 2 videos"), "the folder counts its videos in the words the Library uses");
  assert.ok(page.buttons.includes("Select all"));
  assert.ok(!page.text.includes("Speech-to-text is disabled."));
});

test("ScribeCrate offers language and file selection without the Whisper model catalog", () => {
  const endpoint = "http://scribe:9000";
  for (const isMobile of [false, true]) {
    const page = renderPage(
      <WhisperPage />,
      [
        [
          ["settings"],
          {
            transcription_enabled: "1",
            transcription_provider: "scribecrate",
            transcription_backend_url: endpoint,
            transcription_model: "old-model",
          },
        ],
        [
          ["transcription-health", "scribecrate", endpoint],
          { ok: true, health: { service: "scribecrate", capabilities: { models: ["large-v3"] } } },
        ],
        [["whisper-models"], new SeededError("Unavailable")],
        [["library"], { files: [], newJobs: 0, totalSubtitles: 0 }],
        emptyHistory,
      ],
      { isMobile },
    );
    assert.match(page.text, /ScribeCrate · large-v3/);
    assert.match(page.text, /Auto-detect/);
    assert.ok(page.headings.includes("Transcribe library files"));
    assert.doesNotMatch(page.text, /model list could not be loaded|old-model|Advanced options|Not downloaded/);
  }
});

test("Transcribe shows only the active file's latest speech, escaped and timed, even before opening its folder", () => {
  const active = { kind: "file", status: "running", id: "active", input: "/media/Show/Story.mkv", batchId: "a" };
  const liveSegment = { start: 65.25, end: 66, text: "Look <here>!" };
  const page = renderPage(<WhisperPage />, [
    [["settings"], { transcription_enabled: "1", transcription_backend_url: "http://whisper:8000" }],
    [["library"], { files: [], newJobs: 0, totalSubtitles: 0 }],
    [
      ["transcription-work"],
      {
        items: [
          { ...active, liveSegment },
          { ...active, id: "old", status: "cancelled", liveSegment: { ...liveSegment, text: "discarded" } },
        ],
      },
    ],
    emptyHistory,
  ]);
  assert.match(page.text, /Live transcript 00:01:05 Story.mkv Look <here>!/);
  assert.match(page.html, /Look &lt;here&gt;!/);
  assert.doesNotMatch(page.text, /discarded/);
});

test("an active batch can be cancelled on opening Transcribe without any selection", () => {
  const page = renderPage(<WhisperPage />, [
    [["settings"], { transcription_enabled: "1", transcription_backend_url: "http://whisper:8000" }],
    [["library"], { files: [], newJobs: 0, totalSubtitles: 0 }],
    [
      ["transcription-work"],
      {
        items: [
          { id: "done", kind: "file", status: "succeeded", batchId: "existing", input: "/media/Done.mkv" },
          { id: "next", kind: "file", status: "queued", batchId: "existing", input: "/media/Next.mkv" },
        ],
      },
    ],
    emptyHistory,
  ]);

  assert.ok(page.buttons.includes("Cancel"));
  assert.match(page.text, /Transcribing 1\/2…/);
  assert.doesNotMatch(page.text, /0 selected/);
});

test("while its data loads, Transcribe claims neither that speech-to-text is off nor that nothing was transcribed", () => {
  const page = renderPage(<WhisperPage />);

  assert.equal(page.headings[0], "Transcribe");
  assert.doesNotMatch(page.text, /Speech-to-text is disabled\./);
  assert.ok(!page.links.includes("Open Settings"));
  assert.doesNotMatch(page.text, /No transcription attempts yet\./);
});

test("when its settings fail to load, Transcribe says so and offers Retry", () => {
  const page = renderPage(<WhisperPage />, [
    [["settings"], new SeededError("Request failed with status 500")],
    emptyHistory,
  ]);

  assert.match(page.text, /Could not load the speech-to-text settings: Request failed with status 500/);
  assert.ok(page.buttons.includes("Retry"));
  assert.doesNotMatch(page.text, /Speech-to-text is disabled\./);
});

test("when recent transcriptions fail to load, Transcribe says so instead of listing none", () => {
  const page = renderPage(<WhisperPage />, [
    [["settings"], {}],
    [["transcription-history", 20], new SeededError("Request failed with status 500")],
  ]);

  assert.match(page.text, /Could not load recent transcriptions: Request failed with status 500/);
  assert.ok(page.buttons.includes("Retry"));
  assert.doesNotMatch(page.text, /No transcription attempts yet\./);
});

test("when a refresh fails over loaded data, Transcribe keeps it and says it could not refresh", () => {
  const page = renderPage(<WhisperPage />, [
    [["settings"], new SeededError("Request failed with status 500", {})],
    [["transcription-history", 20], new SeededError("Request failed with status 502", { attempts: [] })],
  ]);

  assert.match(page.text, /Could not refresh the speech-to-text settings: Request failed with status 500/);
  assert.match(page.text, /Could not refresh recent transcriptions: Request failed with status 502/);
  assert.doesNotMatch(page.text, /Could not load/);
  assert.ok(page.text.includes("Speech-to-text is disabled."));
  assert.ok(page.text.includes("No transcription attempts yet."));
});
