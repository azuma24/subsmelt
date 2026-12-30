import test from "node:test";
import assert from "node:assert/strict";
import { Route, Routes } from "react-router-dom";
import { renderPage, SeededError, TEST_APP_VERSION, type QuerySeed } from "../../test-render";
import { SettingsPage } from "./SettingsPage";
import { SettingsLayout } from "./SettingsLayout";

const freshInstall: QuerySeed = [
  [["settings"], {}],
  [["tasks"], []],
  [["jobs"], { jobs: [], queueRunning: false, currentJobId: null }],
];

const settingsRoutes = (
  <Routes>
    <Route path="/settings" element={<SettingsLayout />}>
      <Route index element={<SettingsPage />} />
      <Route path="languages" element={<h1>Languages</h1>} />
      <Route path="usage" element={<h1>Usage</h1>} />
      <Route path="logs" element={<h1>Logs</h1>} />
    </Route>
  </Routes>
);

test("Settings opens on LLM and links to every settings area", () => {
  const page = renderPage(settingsRoutes, freshInstall, { path: "/settings" });
  assert.deepEqual(page.links, [
    "LLM Connection",
    "Translation Engine",
    "Corrections",
    "Sources & Monitoring",
    "Speech-to-text",
    "YouTube",
    "Interface",
    "Languages",
    "Usage",
    "Logs",
  ]);
  assert.match(page.html, /<a[^>]*aria-current="page"[^>]*>LLM Connection<\/a>/);
  assert.ok(page.headings.includes("LLM Connection"));
  assert.ok(page.buttons.includes("+ Add connection"));
  assert.ok(page.text.includes(`SubSmelt v${TEST_APP_VERSION}`));
});

test("desktop settings subpages keep the rail and mark their active destination", () => {
  for (const [path, label] of [
    ["languages", "Languages"],
    ["usage", "Usage"],
    ["logs", "Logs"],
  ]) {
    const page = renderPage(settingsRoutes, freshInstall, { path: `/settings/${path}` });
    assert.ok(page.links.includes("Translation Engine"));
    assert.ok(page.headings.includes(label));
    assert.match(page.html, new RegExp(`<a[^>]*aria-current="page"[^>]*>${label}</a>`));
  }
});

test("phones keep a route back to the settings sections and links to neighboring pages", () => {
  const page = renderPage(settingsRoutes, freshInstall, { path: "/settings/logs", isMobile: true });
  assert.deepEqual(page.links, ["Settings", "Languages", "Usage", "Logs"]);
  assert.match(page.html, /<a[^>]*aria-current="page"[^>]*>Logs<\/a>/);
});

test("Settings saves on its own: no Save button, and nothing to report before an edit", () => {
  const page = renderPage(<SettingsPage />, freshInstall);

  assert.ok(!page.buttons.includes("Save"));
  assert.match(page.html, /<span role="status"[^>]*><\/span>/);
});

test("a fresh install lists what is left to set up", () => {
  const page = renderPage(<SettingsPage />, freshInstall);

  assert.ok(page.text.includes("Setup checklist 0 of 3 done"));
  assert.ok(page.text.includes("○ LLM connection Configure endpoint and model."));
  assert.ok(page.buttons.includes("Open Translations"));
});

test("Sources shows a polling-only watcher as active and offers to pause it", () => {
  const page = renderPage(
    <SettingsPage />,
    [...freshInstall, [["watcher-status"], { running: true, pollIntervalMinutes: 30, nextScanAt: null }]],
    { path: "/settings?section=sources" },
  );
  assert.ok(page.text.includes("Watcher active · Polling every 30 min"));
  assert.ok(page.buttons.includes("Pause monitoring"));
});

test("Speech-to-text defaults to Subsmelt and offers Scribecrate", () => {
  const page = renderPage(<SettingsPage />, freshInstall, { path: "/settings?section=stt" });
  assert.ok(page.headings.includes("Speech to Text Backend"));
  assert.match(page.html, /role="tab"[^>]*aria-selected="true"[^>]*>Subsmelt<\/button>/);
  assert.match(page.html, /role="tab"[^>]*aria-selected="false"[^>]*>Scribecrate<\/button>/);
  assert.match(page.text, /SUBSMELT_WHISPER_TOKEN/);
});

test("ScribeCrate shows the server model and API key help without native backend controls", () => {
  const page = renderPage(
    <SettingsPage />,
    [
      ...freshInstall,
      [
        ["settings"],
        {
          transcription_enabled: "1",
          transcription_provider: "scribecrate",
          transcription_backend_url: "http://scribe:9000",
          scribecrate_backend_url: "http://scribe:9000",
          transcription_model: "old-model",
          transcription_device: "cuda",
        },
      ],
      [
        ["transcription-health", "scribecrate", "http://scribe:9000"],
        {
          ok: true,
          endpointReachable: true,
          health: { service: "scribecrate", tokenAccepted: true, capabilities: { models: ["large-v3"] } },
        },
      ],
    ],
    { path: "/settings?section=stt" },
  );
  assert.match(page.html, /role="tab"[^>]*aria-selected="true"[^>]*>Scribecrate<\/button>/);
  assert.match(page.text, /Scribecrate base URL without \/v1/);
  assert.match(page.text, /Scribecrate API key/);
  assert.match(page.text, /If extraction fails, the job stops/);
  assert.match(page.text, /Speech-to-text backend is reachable/);
  assert.match(page.text, /Model large-v3/);
  assert.match(page.text, /Auto-detect/);
  assert.doesNotMatch(page.html, /SUBSMELT_WHISPER_TOKEN|old-model|cuda|Model cache|ffmpeg|CPU RAM/);
});

test("while settings load, no section offers a control that could save a blank value", () => {
  for (const section of ["llm", "engine", "stt"]) {
    const page = renderPage(<SettingsPage />, [], { path: `/settings?section=${section}` });

    assert.doesNotMatch(page.html, /<(input|select|textarea)\b/, section);
    assert.deepEqual(page.buttons, [], section);
    assert.doesNotMatch(page.text, /Setup checklist/, section);
  }
});

test("when settings fail to load, the page says so and offers Retry instead of a blank form", () => {
  const page = renderPage(<SettingsPage />, [
    [["settings"], new SeededError("Request failed with status 500")],
    [["tasks"], []],
    [["jobs"], { jobs: [], queueRunning: false, currentJobId: null }],
  ]);

  assert.match(page.text, /Could not load settings: Request failed with status 500/);
  assert.ok(page.buttons.includes("Retry"));
  assert.ok(!page.buttons.includes("+ Add connection"));
  assert.doesNotMatch(page.text, /Setup checklist/);
});

test("the setup checklist waits for translation targets and jobs before counting what is done", () => {
  const page = renderPage(<SettingsPage />, [[["settings"], {}]]);

  assert.doesNotMatch(page.text, /Setup checklist/);
  assert.doesNotMatch(page.text, /0 of 3 done/);
});

test("the setup checklist counts a configured LLM as soon as settings arrive", () => {
  const page = renderPage(<SettingsPage />, [
    [["settings"], { _llm_configured: true }],
    [["tasks"], [{ id: 1, target_lang: "French", lang_code: "fr", enabled: 1 }]],
    [["jobs"], { jobs: [], queueRunning: false, currentJobId: null }],
  ]);

  assert.match(page.text, /Setup checklist 2 of 3 done/);
});

test("Settings counts media already discovered in the Library preview before its first queued job", () => {
  const page = renderPage(<SettingsPage />, [
    [["settings"], { _llm_configured: true }],
    [["tasks"], [{ id: 1, target_lang: "French", lang_code: "fr", enabled: 1 }]],
    [["jobs"], { jobs: [], queueRunning: false, currentJobId: null }],
    [["library"], { files: [{ videoPath: "/media/First.mkv", subtitles: [] }] }],
  ]);
  assert.doesNotMatch(page.text, /Setup checklist|Run scan to discover/);
});

test("when a settings refresh fails, the form stays and the page says it could not refresh", () => {
  const page = renderPage(
    <SettingsPage />,
    [
      [["settings"], new SeededError("Request failed with status 500", { youtube_download_dir: "Fixture downloads" })],
      [["tasks"], []],
      [["jobs"], { jobs: [], queueRunning: false, currentJobId: null }],
    ],
    { path: "/settings?section=youtube" },
  );

  assert.match(page.text, /Could not refresh settings: Request failed with status 500/);
  assert.doesNotMatch(page.text, /Could not load settings/);
  assert.match(page.html, /value="Fixture downloads"/);
});

test("when translation targets or jobs fail to load, the setup checklist says so and offers Retry", () => {
  for (const failed of ["tasks", "jobs"]) {
    const page = renderPage(<SettingsPage />, [
      [["settings"], {}],
      [["tasks"], failed === "tasks" ? new SeededError("Request failed with status 500") : []],
      [
        ["jobs"],
        failed === "jobs"
          ? new SeededError("Request failed with status 500")
          : { jobs: [], queueRunning: false, currentJobId: null },
      ],
    ]);

    assert.match(page.text, /Could not load the setup checklist: Request failed with status 500/, failed);
    assert.ok(page.buttons.includes("Retry"), failed);
    assert.doesNotMatch(page.text, /\d of 3 done/, failed);
  }
});
