import test from "node:test";
import assert from "node:assert/strict";
import { emptyFolderSettings, type FolderSettingsInput } from "../../../../shared/folder-settings";
import { renderPage } from "../../../test-render";
import { QualityOptionFields } from "./QualityOptionFields";

const ignore = () => {};
const folder = (settings: Partial<FolderSettingsInput> & { path: string }) => ({
  ...emptyFolderSettings(settings.path),
  ...settings,
  newOnlySince: null,
  baselineVideos: 0,
});
const render = (folders: object[]) =>
  renderPage(<QualityOptionFields settings={{ quality_checks: "1", review_pass: "flag" }} updateAndSave={ignore} />, [
    [["folder-settings"], { folders }],
    [["settings"], {}],
    [["tasks"], []],
  ]);

test("each translation extra names the folders that set it their own way, with a way to their settings", () => {
  const page = render([
    folder({ path: "Movies", reviewPass: "fix" }),
    folder({ path: "YouTube", reviewPass: "off", qualityChecks: "on" }),
    folder({ path: "Serenity", automation: "manual" }),
  ]);

  assert.match(page.text, /Default off\. Subtitle quality checks/, "nothing under transcript cleanup");
  assert.match(page.text, /Default off\. Overridden in 1 folder \(YouTube\) · Folder settings Translation review/);
  assert.match(page.text, /Flag and fix Overridden in 2 folders \(Movies and YouTube\) · Folder settings$/);
  assert.deepEqual(page.links, ["Folder settings", "Folder settings"]);
  assert.equal([...page.html.matchAll(/href="\/settings\?section=sources"/g)].length, 2);
  const checks = /<input type="checkbox"[^>]*aria-describedby="([^"]+)" checked=""/.exec(page.html);
  assert.ok(checks, "the quality checks switch is described by its note");
  assert.match(page.html, new RegExp(`<p id="${checks[1]}"[^>]*>Overridden in 1 folder`));
});

test("no note shows while every folder follows the global settings", () => {
  const page = render([folder({ path: "Serenity", automation: "manual" })]);
  assert.doesNotMatch(page.text, /Overridden/);
  assert.deepEqual(page.links, []);
  assert.doesNotMatch(page.html, /<input type="checkbox"[^>]*aria-describedby/);
});
