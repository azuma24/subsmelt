import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createI18n } from "../../i18n/core";
import { outcomeErrorText, refusalText, sharedWithText } from "./folder-move-text";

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

const anchor = { id: "PLanchor", title: "Anchor", channel: null, folder: "Anchor" };

test("refusals name the unfinished move that holds a folder, a link in the way, and an absent volume by its folder", () => {
  assert.equal(
    refusalText(t, { code: "folder_reserved", playlist: anchor }),
    "An unfinished folder move of Anchor uses that folder. Finish that move first, or choose another name.",
  );
  assert.match(refusalText(t, { code: "symlink", path: "YouTube/Anchor" }), /^YouTube\/Anchor is a link/);
  assert.equal(
    refusalText(t, { code: "volume_away", tree: "notes", path: "/notes/Anchor" }),
    "The notes folder /notes/Anchor is missing or empty. Check that its volume is mounted.",
  );
});

test("a refused Forget or Finish with what is there says why from the disk it read again", () => {
  const files = { count: 23, names: Array.from({ length: 20 }, (_, i) => `YouTube/Serenity/${i}.m4a`) };
  const report = {
    readable: true,
    files: null,
    canFinish: false,
    stoppedBy: [],
    asFound: { token: "t", move: files, changed: files, missing: files, competing: files, refusal: null },
    forget: { allowed: false, reason: "in_other_folder" as const, files },
    error: null,
  };
  assert.match(
    outcomeErrorText(t, { ok: false, error: "server words", code: "move_unresolved", report }),
    /^Cannot run while 23 files of the move are in the folder the playlist does not use: .*19\.m4a and 3 more\.$/,
  );
  assert.match(
    outcomeErrorText(t, { ok: false, error: "server words", code: "move_competing", report }),
    /^Cannot run while 23 files have different files of the same names in the other folder/,
  );
  assert.equal(
    outcomeErrorText(t, { ok: false, error: "This move cannot finish.", code: "move_unreadable" }),
    "This move cannot finish.",
  );
});
