import test from "node:test";
import assert from "node:assert/strict";
import type { HeldFolder, ScanHold } from "../../../shared/scan-hold";
import { SCAN_HOLD_QUERY_KEY } from "../../hooks";
import { renderPage } from "../../test-render";
import { ScanHoldBanner } from "./ScanHoldBanner";

const render = (hold: ScanHold) => renderPage(<ScanHoldBanner />, [[SCAN_HOLD_QUERY_KEY, hold]]);
const held = (folder: string | null, translations: number, transcriptions: number): HeldFolder => ({
  folder,
  reason: "over_limit",
  translations,
  transcriptions,
  notice: "shown",
});

test("held folders are listed with their work, a Start each, Start all and Dismiss", () => {
  const page = render({ limit: 50, folders: [held("Movies", 1050, 1485), held(null, 0, 60)] });

  assert.match(page.html, /role="status"/);
  assert.match(page.text, /Held back: 2,595 new items in 2 folders, each over your limit of 50/);
  assert.match(page.text, /Every other folder started as usual\./);
  assert.match(page.text, /Movies · 1,050 translations, 1,485 transcriptions/);
  assert.match(page.text, /Media folder · 60 transcriptions/);
  assert.deepEqual(page.buttons, ["Start 2,535", "Start 60", "Start all 2,595", "Dismiss"]);
});

test("one held folder has its own Start and no Start all", () => {
  const page = render({ limit: 50, folders: [held("Movies", 64, 0)] });

  assert.match(page.text, /Held back: 64 new items in 1 folder, over your limit of 50/);
  assert.deepEqual(page.buttons, ["Start 64", "Dismiss"]);
});

test("nothing shows for no held folders, dismissed ones, or new folders, which have their own notice", () => {
  assert.doesNotMatch(render({ limit: 50, folders: [] }).html, /role="status"/);
  const hidden = render({ limit: 50, folders: [{ ...held("Movies", 60, 0), notice: "hidden" }] });
  assert.deepEqual(hidden.buttons, []);
  const fresh = render({ limit: 50, folders: [{ ...held("Anchor", 60, 0), reason: "new_folder" }] });
  assert.deepEqual(fresh.buttons, []);
});
