import test from "node:test";
import assert from "node:assert/strict";
import {
  EMPTY_FORM,
  baseRevisions,
  changedElsewhere,
  changes,
  discardMine,
  keepMine,
  edit,
  editMany,
  isDirty,
  receiveServer,
  saved,
  saveStatus,
  sendFailed,
  sending,
  view,
} from "./settings-form.js";

const base = receiveServer(EMPTY_FORM, { model: "gpt", scan_interval: "60", _watcher_running: false });

test("a refetch keeps unsaved edits and takes server changes for untouched keys", () => {
  const form = edit(base, "model", "claude");
  const refetched = receiveServer(form, { model: "gpt", scan_interval: "120", _watcher_running: false });
  assert.deepEqual(view(refetched), { model: "claude", scan_interval: "120", _watcher_running: false });
  assert.equal(isDirty(refetched), true);
});

test("a save that resolves after a newer edit leaves the form dirty", () => {
  const first = edit(base, "model", "claude");
  const body = view(first);
  const second = edit(first, "model", "gemini");
  const afterSave = saved(second, body);
  assert.equal(isDirty(afterSave), true);
  assert.equal(view(afterSave).model, "gemini");
  assert.deepEqual(saved(afterSave, view(afterSave)).edits, {});
});

test("a successful save clears only the edits it carried", () => {
  const form = editMany(base, { model: "claude", scan_interval: "30" });
  const afterSave = saved(form, view(form));
  assert.equal(isDirty(afterSave), false);
  assert.deepEqual(afterSave.server, { model: "claude", scan_interval: "30", _watcher_running: false });
});

test("editing a key back to the server value is not an unsaved change", () => {
  const form = edit(edit(base, "model", "claude"), "model", "gpt");
  assert.equal(isDirty(form), false);
  assert.deepEqual(form.edits, {});
});

test("server-side state can change underneath edits without dropping them", () => {
  const form = edit(base, "scan_interval", "5");
  const toggled = receiveServer(form, { ...form.server, _watcher_running: true });
  assert.deepEqual(view(toggled), { model: "gpt", scan_interval: "5", _watcher_running: true });
  assert.equal(isDirty(toggled), true);
});

test("a save sends only the changed keys, so a stale snapshot cannot overwrite newer values", () => {
  const form = edit(
    receiveServer(EMPTY_FORM, { correction_rule_sets: "[]", auto_scan_interval: "0" }),
    "auto_scan_interval",
    "45",
  );
  assert.deepEqual(changes(form), { auto_scan_interval: "45" });
});

test("saving some keys keeps the rest of the snapshot", () => {
  const form = edit(receiveServer(EMPTY_FORM, { model: "a", port: "1" }), "port", "2");
  const after = saved(sending(form), changes(form));
  assert.deepEqual(view(after), { model: "a", port: "2" });
  assert.equal(isDirty(after), false);
});

test("changing a value back while its save is in flight is sent, so the last choice wins", () => {
  const changed = edit(receiveServer(EMPTY_FORM, { port: "1" }), "port", "2");
  const inFlight = sending(changed);
  const restored = edit(inFlight, "port", "1");
  assert.deepEqual(changes(restored), { port: "1" });
  const afterFirst = saved(restored, { port: "2" });
  assert.deepEqual(changes(afterFirst), { port: "1" });
  const afterSecond = saved(sending(afterFirst), { port: "1" });
  assert.deepEqual(view(afterSecond), { port: "1" });
  assert.equal(isDirty(afterSecond), false);
});

test("with no save in flight, changing a value back is still not an unsaved change", () => {
  const changed = edit(receiveServer(EMPTY_FORM, { port: "1" }), "port", "2");
  const failed = sendFailed(sending(changed), "offline");
  assert.equal(isDirty(failed), true);
  assert.equal(isDirty(edit(failed, "port", "1")), false);
});

test("the save status says Saving while a save waits or is on its way, then how the last save ended", () => {
  const form = edit(base, "model", "claude");
  assert.deepEqual(saveStatus(base, false), { kind: "idle" });
  assert.deepEqual(saveStatus(form, true), { kind: "saving" });
  const inFlight = sending(form);
  assert.deepEqual(saveStatus(inFlight, false), { kind: "saving" });
  assert.deepEqual(saveStatus(saved(inFlight, changes(form)), false), { kind: "saved" });
  assert.deepEqual(saveStatus(sendFailed(inFlight, "offline"), false), {
    kind: "failed",
    message: "offline",
    refused: {},
  });
});

test("a failed save stays failed, with its edit, until a save succeeds or the edit is taken back", () => {
  const failed = sendFailed(sending(edit(base, "model", "claude")), "offline");
  assert.equal(view(failed).model, "claude");
  const another = edit(failed, "scan_interval", "30");
  assert.deepEqual(saveStatus(another, false), { kind: "failed", message: "offline", refused: {} });
  assert.deepEqual(changes(another), { model: "claude", scan_interval: "30" });
  const retried = saved(sending(another), changes(another));
  assert.deepEqual(saveStatus(retried, false), { kind: "saved" });
  assert.deepEqual(saveStatus(edit(failed, "model", "gpt"), false), { kind: "idle" });
});

test("while an older save is still on its way, a newer one that ended does not decide the status", () => {
  const first = sending(edit(base, "model", "claude"));
  const second = sending(edit(first, "scan_interval", "30"));
  assert.deepEqual(saveStatus(saved(second, { model: "claude" }), false), { kind: "saving" });
});

test("a key the server refuses keeps its edit and its reason, and the other keys save", () => {
  const form = sending(editMany(base, { model: "claude", scan_interval: "-1" }));
  const refusedOnly = saved(form, {}, { scan_interval: "scan_interval must be a whole number" });
  assert.deepEqual(changes(refusedOnly), { model: "claude", scan_interval: "-1" });
  const rest = saved(sending(refusedOnly), { model: "claude" });
  assert.deepEqual(changes(rest), { scan_interval: "-1" });
  assert.equal(view(rest).model, "claude");
  assert.deepEqual(saveStatus(rest, false), {
    kind: "failed",
    message: null,
    refused: { scan_interval: "scan_interval must be a whole number" },
  });
});

test("editing a refused key again takes back its refusal until the server answers", () => {
  const refused = saved(sending(edit(base, "scan_interval", "-1")), {}, { scan_interval: "bad" });
  const retyped = edit(refused, "scan_interval", "30");
  assert.deepEqual(retyped.refused, {});
  assert.deepEqual(saveStatus(saved(sending(retyped), changes(retyped)), false), { kind: "saved" });
});

test("a key the server does not use is not reported as saved", () => {
  const form = sending(editMany(base, { model: "claude", retired_key: "1" }));
  const after = saved(form, changes(form), { retired_key: "Not used" });
  assert.deepEqual(changes(after), { retired_key: "1" });
  assert.equal(saveStatus(after, false).kind, "failed");
});

const rules = (...replacements: string[]) =>
  JSON.stringify([{ id: "l1", rules: replacements.map((replace, i) => ({ id: `r${i + 1}`, replace })) }]);
const withLists = receiveServer(EMPTY_FORM, {
  correction_rule_sets: rules("a", "b"),
  context_window: "0",
  _revisions: { correction_rule_sets: "rev1" },
});

test("a list edit goes with the revision it was made from, even after a refetch brings a newer one", () => {
  const form = edit(withLists, "correction_rule_sets", rules("mine", "b"));
  const refetched = receiveServer(form, { ...form.server, _revisions: { correction_rule_sets: "rev2" } });
  assert.deepEqual(baseRevisions(refetched, changes(refetched)), { correction_rule_sets: "rev1" });
  assert.deepEqual(baseRevisions(refetched, { context_window: "3" }), {});
});

test("a list edit made while its last save was on its way goes with the revision that save returned", () => {
  const first = sending(edit(withLists, "correction_rule_sets", rules("one", "b")));
  const body = changes(first);
  const second = edit(first, "correction_rule_sets", rules("two", "b"));
  const landed = saved(second, body, {}, { correction_rule_sets: "rev2" });
  assert.deepEqual(baseRevisions(landed, changes(landed)), { correction_rule_sets: "rev2" });
});

test("a list changed elsewhere is merged with the edit, and the merged list is what goes next", () => {
  const form = sending(edit(withLists, "correction_rule_sets", rules("mine", "b")));
  const merged = changedElsewhere(form, { correction_rule_sets: { value: rules("a", "theirs"), revision: "rev2" } });
  assert.deepEqual(changes(merged), { correction_rule_sets: rules("mine", "theirs") });
  assert.deepEqual(baseRevisions(merged, changes(merged)), { correction_rule_sets: "rev2" });
  assert.deepEqual(saveStatus(merged, false), { kind: "idle" });
});

test("an edit that cannot merge stays on screen, unsent, until it is kept or discarded", () => {
  const form = sending(editMany(withLists, { correction_rule_sets: rules("mine", "b"), context_window: "3" }));
  const conflict = changedElsewhere(form, { correction_rule_sets: { value: rules("theirs", "b"), revision: "rev2" } });
  assert.equal(view(conflict).correction_rule_sets, rules("mine", "b"));
  assert.deepEqual(changes(conflict), { context_window: "3" });
  assert.deepEqual(saveStatus(conflict, false), { kind: "changedElsewhere", keys: ["correction_rule_sets"] });

  const kept = keepMine(conflict);
  assert.deepEqual(changes(kept), { correction_rule_sets: rules("mine", "b"), context_window: "3" });
  assert.deepEqual(baseRevisions(kept, changes(kept)), { correction_rule_sets: "rev2" });

  const discarded = discardMine(conflict);
  assert.equal(view(discarded).correction_rule_sets, rules("theirs", "b"));
  assert.deepEqual(changes(discarded), { context_window: "3" });
});

test("a list that changed again during the merged retry is not merged a second time", () => {
  const form = sending(edit(withLists, "correction_rule_sets", rules("mine", "b")));
  const current = { correction_rule_sets: { value: rules("a", "theirs"), revision: "rev3" } };
  const final = changedElsewhere(form, current, { final: true });
  assert.deepEqual(saveStatus(final, false), { kind: "changedElsewhere", keys: ["correction_rule_sets"] });
  assert.equal(view(final).correction_rule_sets, rules("mine", "theirs"));
});
