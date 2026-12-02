import test from "node:test";
import assert from "node:assert/strict";
import type { ScanHold } from "../../../shared/scan-hold";
import { SCAN_HOLD_QUERY_KEY } from "../../hooks";
import { renderPage } from "../../test-render";
import { ScanHoldBanner } from "./ScanHoldBanner";

const render = (hold: ScanHold) => renderPage(<ScanHoldBanner />, [[SCAN_HOLD_QUERY_KEY, hold]]);

test("a held scan says how much it held, by folder, with Start and Dismiss", () => {
  const page = render({
    status: "held",
    scan: {
      limit: 50,
      folders: [
        { folder: "Movies", translations: 1050, transcriptions: 1485 },
        { folder: "Downloads", translations: 1, transcriptions: 0 },
      ],
    },
  });

  assert.match(page.html, /role="status"/);
  assert.match(page.text, /Scan held back: 2,536 new items, over your limit of 50/);
  assert.match(
    page.text,
    /Movies: 1,050 translations, 1,485 transcriptions · Downloads: 1 translation\. Nothing has started\./,
  );
  assert.deepEqual(page.buttons, ["Start 2,536", "Dismiss"]);
});

test("files directly in the media folder are named as such, and folders past the third are counted", () => {
  const page = render({
    status: "held",
    scan: {
      limit: 3,
      folders: [
        { folder: null, translations: 0, transcriptions: 2 },
        { folder: "A", translations: 1, transcriptions: 0 },
        { folder: "B", translations: 1, transcriptions: 0 },
        { folder: "C", translations: 1, transcriptions: 0 },
        { folder: "D", translations: 1, transcriptions: 0 },
      ],
    },
  });

  assert.match(page.text, /Media folder: 2 transcriptions · A: 1 translation · B: 1 translation · 2 more folders\./);
});

test("nothing shows while no scan is held or after Dismiss", () => {
  assert.doesNotMatch(render({ status: "clear" }).html, /role="status"/);
  const dismissed = render({
    status: "dismissed",
    scan: { limit: 50, folders: [{ folder: "Movies", translations: 60, transcriptions: 0 }] },
  });
  assert.doesNotMatch(dismissed.html, /role="status"/);
  assert.deepEqual(dismissed.buttons, []);
});
