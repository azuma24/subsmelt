import test from "node:test";
import assert from "node:assert/strict";
import { renderPage, SeededError } from "../../test-render";
import { makeYoutubePlaylist } from "../../test-fixtures";
import type { YoutubeFinishAsFoundPlan, YoutubeFolderMoveReport, YoutubeNamedFiles } from "../../types";
import { FinishAsFoundDialog } from "./FinishAsFoundDialog";
import { FolderMoveBanner } from "./FolderMoveBanner";

const ID = "PLserenityLatest0000000001";
const playlist = makeYoutubePlaylist({
  id: ID,
  title: "Serenity - Latest",
  folder: "Latest",
  folderMove: { from: "Latest", to: "Serenity", running: null },
});

const named = (names: string[], count = names.length): YoutubeNamedFiles => ({ count, names });
const NONE = named([]);
const TIDE_NEW = "YouTube/Serenity/Tide talk [serenity001].m4a";
const HARBOR_OLD = "YouTube/Latest/Harbor talk [serenity002].m4a";
const reefs = (count: number) => Array.from({ length: count }, (_, i) => `YouTube/Latest/Reef talk ${i + 1}.m4a`);

const plan = (over: Partial<YoutubeFinishAsFoundPlan> = {}): YoutubeFinishAsFoundPlan => ({
  token: "token-1",
  move: NONE,
  changed: NONE,
  missing: NONE,
  competing: NONE,
  refusal: null,
  ...over,
});

const files = (over: Partial<NonNullable<YoutubeFolderMoveReport["files"]>>) => ({
  total: 2,
  old: 0,
  new: 0,
  linked: 0,
  both: 0,
  blocked: 0,
  shadowed: 0,
  changed_old: 0,
  changed_new: 0,
  conflict: 0,
  missing: 0,
  ...over,
});

const report = (over: Partial<YoutubeFolderMoveReport>): YoutubeFolderMoveReport => ({
  readable: true,
  files: files({}),
  canFinish: false,
  stoppedBy: [],
  blocked: null,
  asFound: plan(),
  forget: { allowed: true, reason: null, files: NONE },
  fault: null,
  ...over,
});

const banner = (seed?: YoutubeFolderMoveReport | SeededError) =>
  renderPage(<FolderMoveBanner playlist={playlist} />, seed ? [[["youtube", "folder-move", ID], seed]] : []);

function buttonTag(html: string, label: string): string {
  const match = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].find(
    ([, , inner]) => inner.replace(/<[^>]+>/g, "").trim() === label,
  );
  assert.ok(match, `a button named ${label}`);
  return match[1]!;
}

const STUCK = report({
  files: files({ total: 202, new: 1, changed_old: 1, missing: 200 }),
  stoppedBy: [
    { state: "changed_old", files: named([HARBOR_OLD]) },
    { state: "missing", files: named(reefs(20), 200) },
  ],
  asFound: plan({ changed: named([HARBOR_OLD]), missing: named(reefs(20), 200) }),
  forget: { allowed: false, reason: "in_other_folder", files: named([TIDE_NEW]) },
});

test("a stuck move names each file that keeps Finish move from completing it, twenty at most and a count of the rest", () => {
  const { text, html } = banner(STUCK);
  assert.match(text, /Files in Serenity: 1 of 202\. Still in Latest: 0\. Until the move ends, SubSmelt downloads/);
  assert.match(text, /makes no subtitles or notes for it, and its files are not translated, transcribed or edited\./);
  assert.match(
    text,
    /1 file in Latest changed since the move began\. YouTube\/Latest\/Harbor talk \[serenity002\]\.m4a/,
  );
  assert.match(text, /200 files are in neither Latest nor Serenity\./);
  assert.equal((html.match(/Reef talk \d+\.m4a/g) ?? []).length, 20);
  assert.match(text, /Reef talk 20\.m4a and 180 more files/);
  assert.doesNotMatch(text, /Details:/);
});

test("a stuck move offers its two ways out and Check again, never Finish move, and says why Forget cannot run", () => {
  const { buttons, html, text } = banner(STUCK);
  assert.deepEqual(buttons, ["Finish with what is there", "Forget this move", "Check again"]);
  assert.match(buttonTag(html, "Finish with what is there"), /text-danger/);
  assert.doesNotMatch(buttonTag(html, "Finish with what is there"), /disabled=""/);
  assert.match(buttonTag(html, "Forget this move"), /disabled=""/);
  assert.match(
    text,
    /Forget this move Cannot run while 1 file of the move is in the folder the playlist does not use: YouTube\/Serenity\/Tide talk \[serenity001\]\.m4a\./,
  );
  assert.match(text, /You see the list before anything changes\./);
});

test("two files of one name between the folders block Finish with what is there, by name", () => {
  const competing = report({
    ...STUCK,
    stoppedBy: [{ state: "blocked", files: named([HARBOR_OLD]) }],
    asFound: plan({ competing: named([HARBOR_OLD]) }),
  });
  const { html, text } = banner(competing);
  assert.match(text, /1 file is still in Latest, and a different file has its name in Serenity\./);
  assert.match(buttonTag(html, "Finish with what is there"), /disabled=""/);
  assert.match(
    text,
    /Cannot run while 1 file has a different file of the same name in the other folder: YouTube\/Latest\/Harbor talk \[serenity002\]\.m4a\. Move or rename one of the two by hand/,
  );
});

test("a move the disk can complete offers Finish move as the primary action, counting a file cut short as still to move", () => {
  const finishable = report({
    canFinish: true,
    files: files({ total: 3, new: 1, old: 1, linked: 1 }),
    forget: { allowed: false, reason: "in_other_folder", files: named([TIDE_NEW]) },
  });
  const { buttons, html, text } = banner(finishable);
  assert.deepEqual(buttons, ["Finish move"]);
  assert.match(buttonTag(html, "Finish move"), /bg-accent/);
  assert.doesNotMatch(buttonTag(html, "Finish move"), /danger/);
  assert.match(text, /Files in Serenity: 1 of 3\. Still in Latest: 2\./);
  assert.match(text, /Moves the 2 files still in Latest to Serenity and ends the move\./);
  assert.doesNotMatch(text, /Finish move cannot complete it/);

  const untouched = report({ canFinish: true, files: files({ total: 2, old: 2 }) });
  assert.deepEqual(banner(untouched).buttons, ["Finish move", "Forget this move"]);
  assert.match(
    banner(untouched).text,
    /Ends the move without moving any file\. The playlist keeps the folder Latest\./,
  );
});

test("a record that cannot be read shows why, and offers only what does not need it", () => {
  const unreadable = report({
    readable: false,
    files: null,
    asFound: null,
    forget: { allowed: true, reason: null, files: NONE },
    fault: { code: "version", found: "3", reads: 4 },
  });
  const { buttons, text } = banner(unreadable);
  assert.match(text, /SubSmelt cannot read the record of this move, so it cannot finish it\. Until the move ends/);
  assert.match(
    text,
    /Details: The record was written by another version of SubSmelt \(record version 3; this version reads version 4\)\./,
  );
  assert.deepEqual(buttons, ["Forget this move", "Check again"]);
});

test("a folder that cannot be read is named, no file is counted, and nothing is offered but to check again", () => {
  const blocked = report({
    blocked: { code: "unreadable", path: "YouTube/Serenity", system: "EACCES: permission denied, scandir" },
    files: null,
    asFound: null,
    forget: { allowed: false, reason: "unreadable", files: NONE },
  });
  const { buttons, html, text } = banner(blocked);
  assert.match(
    text,
    /YouTube\/Serenity cannot be read, so SubSmelt does not know what is in it\. Check its permissions and that its volume is mounted\. The system's message: EACCES: permission denied, scandir/,
  );
  assert.doesNotMatch(text, /Files in Serenity|in neither|because of these files/);
  assert.match(text, /Cannot run while a folder of the move cannot be read\./);
  assert.deepEqual(buttons, ["Forget this move", "Check again"]);
  assert.match(buttonTag(html, "Forget this move"), /disabled=""/);
  assert.doesNotMatch(buttonTag(html, "Check again"), /disabled=""/);
});

test("while the disk is read the banner holds a skeleton, and a failed read says so with Check again", () => {
  const loading = banner();
  assert.match(loading.html, /aria-busy="true"/);
  assert.match(loading.text, /Reading the disk…/);
  assert.deepEqual(loading.buttons, []);

  const failed = banner(new SeededError("connection refused"));
  assert.match(failed.text, /SubSmelt could not read where the files are: connection refused/);
  assert.deepEqual(failed.buttons, ["Check again"]);
});

test("Finish with what is there lists what it will do, only the parts that hold files", () => {
  const dialog = (changed: boolean) =>
    renderPage(
      <FinishAsFoundDialog
        plan={plan({ move: named([TIDE_NEW.replace("Serenity", "Latest")]), changed: named(reefs(20), 25) })}
        to="Serenity"
        changed={changed}
        busy={false}
        onConfirm={() => undefined}
        onCancel={() => undefined}
      />,
    );
  const { headings, buttons, text } = dialog(false);
  assert.deepEqual(headings, ["Finish with what is there?"]);
  assert.match(text, /1 file moves to Serenity\. YouTube\/Latest\/Tide talk \[serenity001\]\.m4a/);
  assert.match(text, /25 files changed since the move began\. They are kept as they are now, in Serenity\./);
  assert.match(text, /and 5 more files/);
  assert.doesNotMatch(text, /neither folder/);
  assert.doesNotMatch(text, /changed since this list was read/);
  assert.deepEqual(buttons, ["Cancel", "Finish with what is there"]);
  assert.match(dialog(true).text, /The files on disk changed since this list was read\. Check the new list/);
});
