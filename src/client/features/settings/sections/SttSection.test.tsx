import test from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../../../test-render";
import { SttSection } from "./SttSection";

test("ScribeCrate shows the server's active model, connection guidance and language without model management", () => {
  const settings = {
    transcription_enabled: "1",
    transcription_backend_url: "http://speech:9000",
    scribecrate_backend_url: "http://speech:9000",
    transcription_provider: "scribecrate",
    transcription_model: "legacy-model",
  };
  const page = renderPage(
    <SttSection
      settings={settings}
      dirty={false}
      onTest={async () => true}
      updatePrompt={() => {}}
      updateAndSave={() => {}}
      updateManyAndSave={() => {}}
    />,
    [
      [
        ["transcription-health", "scribecrate", settings.transcription_backend_url],
        {
          ok: true,
          endpointReachable: true,
          health: { service: "scribecrate", tokenAccepted: true, capabilities: { models: ["large-v3"] } },
        },
      ],
    ],
  );
  assert.match(page.html, /role="tablist" aria-label="Speech to Text Backend"/);
  assert.match(page.html, /role="tab"[^>]*aria-selected="true"[^>]*>Scribecrate/);
  assert.match(page.html, /role="tabpanel"/);
  assert.match(page.text, /Active service Scribecrate/);
  assert.match(page.text, /Beam size.*Temperature.*Initial prompt.*Word timestamps/);
  assert.doesNotMatch(page.text, /Use Scribecrate/);
  assert.match(page.text, /Scribecrate base URL without \/v1/);
  assert.match(page.text, /Scribecrate API key/);
  assert.match(page.text, /Language Auto-detect/);
  assert.match(page.text, /Speech-to-text backend is reachable/);
  assert.match(page.text, /Model large-v3/);
  assert.match(page.text, /stops without uploading the video/);
  assert.doesNotMatch(page.text, /legacy-model|Model cache|CPU RAM|Current request defaults|Download or remove/);
});
