import test from "node:test";
import assert from "node:assert/strict";
import { type Bundle, createI18n } from "../../i18n";
import en from "../../locales/en/translation.json";
import { renderPage } from "../../test-render";
import { makeJob } from "../../test-fixtures";
import { fixedMessage, QualitySection } from "./QualitySection";

const t = createI18n({ language: "en", fallback: "en", bundles: { en: en as Bundle } }).t;

test("after a Fix the toast says what changed and what each kind still flagged needs instead", () => {
  assert.equal(fixedMessage(t, { ok: true, fixed: 3, remaining: [] }), "Fixed 3 lines.");
  assert.equal(
    fixedMessage(t, {
      ok: true,
      fixed: 415,
      remaining: [
        { kind: "overlap", count: 1, fixable: 0 },
        { kind: "long_line", count: 112, fixable: 0 },
      ],
    }),
    "Fixed 415 lines. 1 line starts together with another. Retime it in a subtitle editor, as the preview edits text only. 112 lines need more than two rows. Shorten their translation in the preview, or split them in a subtitle editor.",
  );
});

test("a Fix that changed nothing never leads with a count of zero", () => {
  const message = fixedMessage(t, { ok: true, fixed: 0, remaining: [{ kind: "short", count: 2, fixable: 0 }] });
  assert.equal(
    message,
    "Nothing in this file can be fixed by rule. 2 lines cannot stay on screen long enough before the next one starts. Retime them in a subtitle editor, as the preview edits text only.",
  );
  assert.doesNotMatch(message, /Fixed 0/);
});

test("a finished job shows its quality check only while its folder has quality checks on", () => {
  const job = (qualityChecks: boolean, status = "done") =>
    makeJob({ id: 4, status, quality_options: { transcriptCleanup: false, qualityChecks, reviewPass: "off" } });
  const globalOn = [["settings"], { quality_checks: "1" }] as const;

  assert.equal(renderPage(<QualitySection job={job(false)} />, [globalOn]).text, "");
  assert.match(renderPage(<QualitySection job={job(true)} />, []).text, /^Subtitle quality Checking subtitle quality/);
  assert.equal(renderPage(<QualitySection job={job(true, "translating")} />, []).text, "");
});
