import test from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../../../test-render";
import { SubtitleIntakeSection } from "./SubtitleIntakeSection";

const render = (rules: object[]) =>
  renderPage(
    <SubtitleIntakeSection folders={["Movies", "Shows"]} rawRules={JSON.stringify(rules)} onChange={() => {}} />,
  );

test("a source rule offers other languages as a labelled switch, off for a rule saved before the option", () => {
  const legacy = render([{ path: "Movies", language: "eng", fallback: "off" }]);

  assert.match(legacy.html, /<label[^>]*><input type="checkbox" switch=""(?![^>]*checked)[^>]*>/);
  assert.ok(legacy.text.includes("If English is missing, use the best subtitle in another language"));
  assert.ok(!legacy.text.includes("Other languages if missing"));

  const allowed = render([{ path: "Movies", language: "eng", fallback: "off", otherLanguages: true }]);
  assert.ok(allowed.text.includes("Leave for review · Other languages if missing"), allowed.text);
});
