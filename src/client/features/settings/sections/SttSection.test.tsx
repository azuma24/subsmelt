import test from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../../../test-render";
import type { LemonadeModel } from "../../../../shared/transcription";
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

function lemonadePage(lemonadeModels: LemonadeModel[]) {
  const url = "http://speech:13305";
  return renderPage(
    <SttSection
      settings={{
        transcription_enabled: "1",
        transcription_provider: "lemonade",
        lemonade_backend_url: url,
        lemonade_model: "Whisper-Large-v3",
        transcription_model: "legacy-model",
      }}
      dirty={false}
      onTest={async () => true}
      updatePrompt={() => {}}
      updateAndSave={() => {}}
      updateManyAndSave={() => {}}
    />,
    [
      [
        ["transcription-health", "lemonade", url],
        {
          ok: true,
          endpointReachable: true,
          health: { service: "lemonade", tokenAccepted: true, capabilities: { lemonadeModels } },
        },
      ],
    ],
  );
}

const small = { id: "Whisper-Small", sizeGb: 0.488, downloaded: false };

test("Lemonade offers every Whisper size and only the controls it has", () => {
  const page = lemonadePage([small, { id: "Whisper-Large-v3", sizeGb: 3.1, downloaded: true }]);
  assert.match(page.text, /Active service Lemonade/);
  assert.match(page.html, /<option value="Whisper-Large-v3" selected="">Whisper-Large-v3 \(3.1 GB\)/);
  assert.match(page.html, /<option value="Whisper-Small">Whisper-Small \(0.49 GB, not downloaded\)/);
  assert.match(page.text, /Lemonade setup guide/);
  assert.match(page.text, /audio only, never the video/);
  assert.doesNotMatch(page.text, /legacy-model|Beam size|Upload audio only|Download or remove|first video takes/);
});

test("choosing a Lemonade model that is not downloaded says the first video takes longer", () => {
  const page = lemonadePage([small, { id: "Whisper-Large-v3", sizeGb: 3.1, downloaded: false }]);
  assert.match(page.text, /first video takes longer/);
});

test("the saved Lemonade model stays selected before the server has listed any", () => {
  assert.match(lemonadePage([]).html, /<option value="Whisper-Large-v3" selected="">Whisper-Large-v3</);
});
