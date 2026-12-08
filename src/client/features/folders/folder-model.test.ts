import test from "node:test";
import assert from "node:assert/strict";
import { resolveFolderSettings, type FolderSettingsEntry } from "../../../shared/folder-settings";
import { createI18n, type Bundle } from "../../i18n";
import en from "../../locales/en/translation.json";
import { folderTags } from "./folder-model";

const { t } = createI18n({ language: "en", fallback: "en", bundles: { en: en as Bundle } });
const defaults = { noSubtitle: "ask" as const, withoutVideo: false };

const automationTag = (records: Map<string, FolderSettingsEntry>) =>
  folderTags(resolveFolderSettings("Movies", records, defaults), [], t, "en")[0];

test("a folder that follows the global settings says what it will do, and stands out because it translates on its own", () => {
  assert.deepEqual(automationTag(new Map()), {
    key: "automation",
    label: "Automation: auto-translates new subtitles",
    emphasis: true,
  });
});
