import test from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../../../test-render";
import { SttDeviceFields } from "./SttAdvancedFields";

const settings = { transcription_device: "cuda" };
const ignore = () => {};

test("a Mac host shows no device field", () => {
  const page = renderPage(
    <SttDeviceFields
      settings={settings}
      updateAndSave={ignore}
      host={{ os: "macos", arch: "arm64", accelerator: "metal", gpuName: "Apple M5 Pro", memoryMb: 49152 }}
    />,
  );

  assert.equal(page.text, "");
});

test("a CUDA host shows the stored device with its help", () => {
  const page = renderPage(
    <SttDeviceFields
      settings={settings}
      updateAndSave={ignore}
      host={{ os: "windows", arch: "x86_64", accelerator: "cuda", gpuName: "RTX 4090", memoryMb: 24564 }}
    />,
  );

  assert.equal(page.text, "Device CPU is the safe default. External backends may support cuda.");
  assert.ok(page.html.includes('value="cuda"'));
});

test("a backend that predates host keeps the device field", () => {
  const page = renderPage(
    <SttDeviceFields settings={settings} updateAndSave={ignore} host={{ os: "unknown", accelerator: "cpu" }} />,
  );

  assert.ok(page.text.startsWith("Device "));
});
