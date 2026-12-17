import test from "node:test";
import assert from "node:assert/strict";
import type { CleanupChanges, CleanupLine } from "../../../shared/transcript-cleanup";
import { type Bundle, createI18n } from "../../i18n";
import en from "../../locales/en/translation.json";
import { renderPage, SeededError, type QuerySeed } from "../../test-render";
import { makeJob } from "../../test-fixtures";
import type { Job } from "../../types";
import { CleanupChangesDialog } from "./CleanupChangesDialog";
import { restoreConfirmMessage } from "./CleanupRestore";
import { JobDetailsDrawer } from "./JobDetailsDrawer";

const t = createI18n({ language: "en", fallback: "en", bundles: { en: en as Bundle } }).t;
const SRT = "/media/Serenity/Episode 1.en.srt";

const renderDialog = (seed: QuerySeed = [], isMobile = false) =>
  renderPage(<CleanupChangesDialog jobId={7} srtPath={SRT} onClose={() => {}} />, seed, { isMobile });
const withChanges = (changes: CleanupChanges): QuerySeed => [[["transcript-cleanup", 7], changes]];

const line = (index: number, before: string, after: string, now = after): CleanupLine => ({
  index,
  start: index * 61_000,
  end: index * 61_000 + 900,
  before,
  after,
  now,
});
const cleaned = (...lines: CleanupLine[]): CleanupChanges => ({
  status: "cleaned",
  revision: "r1",
  cleanedAt: "2026-12-09 10:00:00",
  lines,
});

const drawerFor = (cleanup: object) =>
  renderPage(
    <JobDetailsDrawer
      job={makeJob({ id: 7, status: "done", srt_path: SRT, transcript_cleanup: JSON.stringify(cleanup) }) as Job}
      open
      onClose={() => {}}
      onOpenLogs={() => {}}
    />,
  );

test("the details offer the changed lines when the cleanup changed lines, found them cleaned, or was restored", () => {
  for (const cleanup of [
    { status: "cleaned", lines: 4 },
    { status: "skipped", reason: "already_cleaned" },
    { status: "skipped", reason: "restored" },
  ]) {
    assert.ok(drawerFor(cleanup).buttons.includes("Show changed lines"), JSON.stringify(cleanup));
  }
  for (const cleanup of [
    { status: "cleaned", lines: 0 },
    { status: "skipped", reason: "not_transcript" },
    { status: "skipped", reason: "no_answer" },
  ]) {
    assert.ok(!drawerFor(cleanup).buttons.includes("Show changed lines"), JSON.stringify(cleanup));
  }
  assert.match(
    drawerFor({ status: "skipped", reason: "restored" }).text,
    /Transcript cleanup skipped: the transcript was restored to its text from before the cleanup/,
  );
});

test("each changed line shows its cue number, time, and the text before and after with the change marked", () => {
  const dialog = renderDialog(withChanges(cleaned(line(2, "I think their going home", "I think they're going home"))));

  assert.match(dialog.text, /1 line changed on/);
  assert.match(dialog.text, /#2 00:02:02 Before I think their going home After I think they're going home/);
  assert.match(dialog.html, /<del[^>]*>their<\/del>/);
  assert.match(dialog.html, /<ins[^>]*>they&#x27;re<\/ins>/);
  assert.ok(dialog.buttons.includes("Restore original"));
});

test("a line changed again since the cleanup shows what it reads now, and the list says Restore keeps it", () => {
  const dialog = renderDialog(
    withChanges(cleaned(line(1, "cue 1", "Cue 1.", "Cue one, by hand."), line(2, "cue 2", "Cue 2."))),
  );

  assert.match(dialog.text, /2 lines changed on/);
  assert.match(dialog.text, /1 line was changed again after the cleanup, by hand or by a Corrections rule\./);
  assert.match(dialog.text, /#1 00:01:01 Changed since Before cue 1 After Cue 1\. Now Cue one, by hand\./);
  assert.ok(dialog.buttons.includes("Restore original"));
});

test("when every line was changed again since, there is nothing to restore and no Restore button", () => {
  const dialog = renderDialog(withChanges(cleaned(line(1, "cue 1", "Cue 1.", "Cue one."))));
  assert.match(dialog.text, /Every line here was changed again after the cleanup, so there is nothing to restore\./);
  assert.ok(!dialog.buttons.includes("Restore original"));
});

test("a cleanup that changed nothing, or whose changes no longer match the file, says so and offers no Restore", () => {
  const cases: [CleanupChanges, RegExp][] = [
    [cleaned(), /The cleanup changed no lines in this transcript\./],
    [{ status: "retranscribed" }, /Whisper wrote this transcript again after the cleanup/],
    [{ status: "cues_changed" }, /Cues were added to or removed from the transcript after the cleanup/],
    [{ status: "missing" }, /The transcript file is gone\./],
    [{ status: "unrecorded" }, /SubSmelt has no record of which lines this cleanup changed\./],
    [{ status: "restored", restoredAt: "2026-12-09 11:00:00" }, /Restored on .*: the cleanup's changes were undone/],
  ];
  for (const [changes, message] of cases) {
    const dialog = renderDialog(withChanges(changes));
    assert.match(dialog.text, message);
    assert.ok(!dialog.buttons.includes("Restore original"), changes.status);
  }
});

test("while the lines load the list is busy, and a failed load offers Retry", () => {
  const loading = renderDialog();
  assert.match(loading.html, /aria-busy="true"/);
  assert.match(loading.text, /Loading the changed lines…/);
  assert.ok(!loading.buttons.includes("Restore original"));

  const failed = renderDialog([[["transcript-cleanup", 7], new SeededError("HTTP 500")]]);
  assert.match(failed.text, /Could not load the lines the cleanup changed\./);
  assert.ok(failed.buttons.includes("Retry"));
});

test("the dialog names the transcript and fills the screen on a phone", () => {
  const dialog = renderDialog(withChanges(cleaned(line(2, "cue 2", "Cue 2."))), true);
  assert.deepEqual(dialog.headings, ["Transcript cleanup"]);
  assert.match(dialog.text, /Episode 1\.en\.srt/);
  assert.match(dialog.html, /role="dialog"[^>]*class="[^"]*h-full/);
});

test("the confirm says which lines go back, which stay, and that translations stay until Re-translate", () => {
  assert.equal(
    restoreConfirmMessage(t, 3, 0),
    "3 lines go back to their text from before the cleanup, and the cleanup does not run on this transcript again.\n\n" +
      "Translations already made from the cleaned transcript stay as they are. Re-translate makes them again from the restored one.",
  );
  assert.match(
    restoreConfirmMessage(t, 1, 2),
    /^1 line goes back to its text from before the cleanup.*\n\n2 lines changed again after the cleanup, by hand or by a Corrections rule, stay as they read now\.\n\nTranslations/s,
  );
});
