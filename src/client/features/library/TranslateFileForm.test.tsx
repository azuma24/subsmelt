import test from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../../test-render";
import type { Task } from "../../types";
import { makeTask, makeTaskStatus } from "../../test-fixtures";
import { resolveTargetLanguage } from "../convert/resolve-language";
import { TranslateFileForm, translateFileRequest } from "./TranslateFileForm";

const srtPath = "/media/show/Episode 01.srt";
const task = (id: number, lang_code: string, target_lang: string): Task => makeTask({ id, target_lang, lang_code });

test("a resolved language submits its code and prompt name; an ambiguous one submits nothing", () => {
  assert.deepEqual(
    translateFileRequest(srtPath, { kind: "language", resolution: resolveTargetLanguage("Traditional Chinese") }),
    { srtPath, langCode: "zh-TW", targetLang: "Traditional Chinese (Taiwan)" },
  );
  assert.equal(translateFileRequest(srtPath, { kind: "language", resolution: resolveTargetLanguage("Chinese") }), null);
  assert.equal(
    translateFileRequest(srtPath, { kind: "language", resolution: resolveTargetLanguage("Klingonese") }),
    null,
  );
  assert.deepEqual(translateFileRequest(srtPath, { kind: "task", task: task(3, "fr", "French") }), {
    srtPath,
    taskId: 3,
  });
});

test("the form offers only tasks the subtitle lacks and holds Translate until a language is chosen", () => {
  const page = renderPage(
    <TranslateFileForm
      srtPath={srtPath}
      existingTasks={[makeTaskStatus({ taskId: 1, langCode: "eng", targetLang: "English", status: "done", jobId: 4 })]}
      onQueued={() => {}}
      onCancel={() => {}}
    />,
    [[["tasks"], [task(1, "eng", "English"), task(2, "ja", "Japanese")]]],
  );

  assert.deepEqual(page.buttons, ["Japanese · ja", "Cancel", "Translate"]);
  assert.match(page.html, /<button type="submit" disabled=""[^>]*>Translate<\/button>/);
});

test("a restored task with no language is not offered; the form says to give it one under Languages", () => {
  const restored = makeTask({ id: 4, target_lang: "Restored task 4 (qqq)", lang_code: "qqq", enabled: 0, restored: 1 });
  const page = renderPage(
    <TranslateFileForm srtPath={srtPath} existingTasks={[]} onQueued={() => {}} onCancel={() => {}} />,
    [[["tasks"], [task(2, "ja", "Japanese"), restored]]],
  );

  assert.deepEqual(page.buttons, ["Japanese · ja", "Cancel", "Translate"]);
  assert.match(page.text, /Restored task 4 \(qqq\)/);
  assert.match(page.html, /href="\/settings\/languages"/);
});
