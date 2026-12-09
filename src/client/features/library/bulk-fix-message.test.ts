import test from "node:test";
import assert from "node:assert/strict";
import { type Bundle, createI18n } from "../../i18n";
import en from "../../locales/en/translation.json";
import ja from "../../locales/ja/translation.json";
import { bulkFixMessage } from "./bulk-fix-message";

const t = createI18n({ language: "en", fallback: "en", bundles: { en: en as Bundle } }).t;

test("Fix quality reports the lines and files it fixed, the files it found clean, and why it skipped the rest", () => {
  assert.equal(
    bulkFixMessage(t, {
      ok: true,
      fixed: 42,
      files: 4,
      unchanged: 1,
      skipped: [
        { id: 7, reason: "in_use" },
        { id: 8, reason: "missing" },
        { id: 9, reason: "missing" },
      ],
    }),
    "Fixed 42 lines in 4 files. 1 file had nothing left to fix. 1 file skipped: another job writes it, or it is being translated. 2 files skipped: the translated files are missing.",
  );
  assert.equal(
    bulkFixMessage(t, { ok: true, fixed: 1, files: 1, unchanged: 0, skipped: [] }),
    "Fixed 1 line in 1 file.",
  );
});

test("a second run says nothing was left to fix, and a run that only skipped leads with the reasons", () => {
  assert.equal(
    bulkFixMessage(t, { ok: true, fixed: 0, files: 0, unchanged: 3, skipped: [] }),
    "Nothing was left to fix by rule.",
  );
  assert.equal(
    bulkFixMessage(t, { ok: true, fixed: 0, files: 0, unchanged: 0, skipped: [{ id: 3, reason: "unsupported" }] }),
    "1 file skipped: quality fixes cover SRT and VTT files only.",
  );
});

test("the report reads whole in a language with no plural forms", () => {
  const japanese = createI18n({ language: "ja", fallback: "en", bundles: { en: en as Bundle, ja: ja as Bundle } }).t;
  assert.equal(
    bulkFixMessage(japanese, { ok: true, fixed: 5, files: 2, unchanged: 0, skipped: [{ id: 1, reason: "failed" }] }),
    "2 件のファイルで 5 行を修正しました。 1 件のファイルをスキップしました。読み込みまたは書き込みができませんでした。",
  );
});
