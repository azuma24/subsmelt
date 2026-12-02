import test from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../../test-render";
import { ConfigLoadErrorBanner, configLoadFailureOf } from "./ConfigLoadErrorBanner";
import { ConnectionsPanel } from "./ConnectionsPanel";
import { REDACTED_SECRET } from "./settings-model";

const noop = () => {};

test("an unreadable config.json shows what happened, where the copy is, and how to replace it", () => {
  const failure = configLoadFailureOf({
    _config_load_error: {
      file: "/config/config.json",
      backup: "/config/config.json.broken-2026",
      message: "Unexpected end of JSON input",
    },
  });
  assert.ok(failure);
  const page = renderPage(<ConfigLoadErrorBanner failure={failure} />);

  assert.match(page.text, /\/config\/config\.json could not be read\./);
  assert.match(page.text, /A copy is at \/config\/config\.json\.broken-2026\./);
  assert.match(page.text, /Unexpected end of JSON input/);
  assert.ok(page.buttons.includes("Replace config file"));
  assert.equal(configLoadFailureOf({ _config_load_error: null }), null);
});

test("connection fields an environment variable sets are read-only and say which variable", () => {
  const settings = {
    _env_pinned: ["llm_endpoint", "api_key"],
    llm_connections: JSON.stringify([
      {
        id: "local",
        label: "Local",
        provider: "local",
        apiKey: REDACTED_SECRET,
        model: "qwen",
        endpoint: "http://env-llm:1/v1",
        enabled: true,
        order: 0,
      },
    ]),
  };
  const page = renderPage(<ConnectionsPanel settings={settings} update={noop} addToast={noop} />);

  assert.match(page.html, /<input[^>]*readonly=""[^>]*value="http:\/\/env-llm:1\/v1"/i);
  assert.match(page.text, /Set by the LLM_ENDPOINT environment variable\. Change it there\./);
  assert.match(page.text, /Set by the API_KEY environment variable\./);
  assert.doesNotMatch(page.text, /MODEL environment variable/);
});

test("a connection shows its own temperature with a way back to the global one, or the global one as a hint", () => {
  const connection = { provider: "local", apiKey: "", model: "m", endpoint: "http://llm.test/v1", enabled: true };
  const settings = {
    temperature: "0.3",
    llm_mode: "fallback",
    llm_connections: JSON.stringify([
      { ...connection, id: "serenity", label: "Serenity", order: 0, temperature: 0.6 },
      { ...connection, id: "anchor", label: "Anchor", order: 1 },
    ]),
  };
  const page = renderPage(<ConnectionsPanel settings={settings} update={noop} addToast={noop} />);

  const temperatureInputs = page.html.match(/<input[^>]*type="number"[^>]*step="0.1"[^>]*>/g) ?? [];
  assert.equal(temperatureInputs.length, 2);
  assert.match(temperatureInputs[0], /value="0.6"/);
  assert.match(temperatureInputs[1], /value=""/);
  assert.match(temperatureInputs[1], /placeholder="Global: 0.3"/);
  assert.equal(page.buttons.filter((label) => label === "Use global").length, 1);
});

test("a connection shows its own parallel chunks with a way back to the global value, and Find maximum", () => {
  const connection = { provider: "local", apiKey: "", model: "m", endpoint: "http://llm.test/v1", enabled: true };
  const settings = {
    parallel_chunks: "4",
    llm_mode: "fallback",
    llm_connections: JSON.stringify([
      { ...connection, id: "serenity", label: "Serenity", order: 0, parallelChunks: 16 },
      { ...connection, id: "anchor", label: "Anchor", order: 1 },
    ]),
  };
  const page = renderPage(<ConnectionsPanel settings={settings} update={noop} addToast={noop} />);

  const inputs = page.html.match(/<input[^>]*type="number"[^>]*step="1"[^>]*>/g) ?? [];
  assert.equal(inputs.length, 2);
  assert.match(inputs[0], /value="16"/);
  assert.match(inputs[0], /max="32"/);
  assert.match(inputs[1], /value=""/);
  assert.match(inputs[1], /placeholder="Global: 4"/);
  assert.match(page.text, /How many chunk requests this server gets at once\. Find maximum tests what it handles\./);
  assert.equal(page.buttons.filter((label) => label === "Find maximum").length, 2);
});
