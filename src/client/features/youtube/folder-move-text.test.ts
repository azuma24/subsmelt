import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createI18n } from "../../i18n/core";
import { refusalText, sharedWithText } from "./folder-move-text";

const en = JSON.parse(readFileSync(join(process.cwd(), "src", "client", "locales", "en", "translation.json"), "utf8"));
const { t } = createI18n({ language: "en", fallback: "en", bundles: { en } });

test("a busy refusal says how many more titles it leaves out", () => {
  const text = refusalText(t, {
    code: "busy",
    work: [{ kind: "download", titles: ["Tide", "Reef", "Shoal"], count: 5 }],
  });
  assert.match(text, /downloading Tide, Reef, Shoal and 2 more/);
});

test("follows that share a title are told apart by channel, or by folder when no channel is known", () => {
  const latest = (id: string, channel: string | null, folder: string) => ({ id, title: "Latest", channel, folder });
  assert.equal(
    sharedWithText(t, [latest("PLanchor", "Anchor", "Latest"), latest("PLother", null, "Latest/Archive")]),
    "Latest (Anchor), Latest (Latest/Archive)",
  );
  assert.match(
    refusalText(t, { code: "folder_in_use", by: latest("PLanchor", "Anchor", "Anchor") }),
    /^Latest \(Anchor\) already saves into that folder/,
  );
  assert.equal(sharedWithText(t, [{ id: "PLtalks", title: "Talks", channel: null, folder: "Talks" }]), "Talks");
});
