/**
 * Settings page form state: the last server snapshot plus the keys the user has
 * changed since they were last saved. Keeping the two apart is what lets a
 * refetch land without discarding typing, and lets a save that finishes after a
 * newer edit clear only the edits it actually carried.
 */
import { rebaseList } from "../../lib/list-merge";
import type { ListRevisions, ListSnapshot } from "../../api";

export type SettingsValues = Record<string, unknown>;

/** Setting keys the server refused, each with its reason. */
export type Refusals = Record<string, string>;

/** How the last save ended. A failure keeps its edits pending, so it can be retried. */
type Settled = { kind: "idle" } | { kind: "saved" } | { kind: "failed"; message: string };
export type SaveStatus =
  | { kind: "idle" }
  | { kind: "saved" }
  | { kind: "saving" }
  /** List edits that could not merge with the list as it was changed elsewhere; they wait to be kept or discarded. */
  | { kind: "changedElsewhere"; keys: string[] }
  /** `message`: why a whole save failed. `refused`: keys the server would not take, which wait while the others save. */
  | { kind: "failed"; message: string | null; refused: Refusals };

/** A pick (button, toggle, select) saves at once; typing saves once it pauses. */
export type EditKind = "pick" | "typing";

/** How long typing must pause before it is saved. */
export const TYPING_PAUSE_MS = 500;

export interface SettingsForm {
  /** Null until the first snapshot arrives. Nothing may read or edit the form before then. */
  server: SettingsValues | null;
  edits: SettingsValues;
  /** Saves on their way to the server. Until they land, `server` may not be what the server will hold. */
  inFlight: number;
  settled: Settled;
  /** Edits the server refused. Each keeps its edit, so it is sent again with the next save. */
  refused: Refusals;
  /**
   * The list each pending edit of a list setting was made from. A save sends its
   * revision, so a list changed elsewhere since is refused rather than undone.
   */
  bases: Record<string, ListSnapshot>;
  /** List edits that could not merge with a change made elsewhere: shown, but not sent until kept. */
  changedElsewhere: string[];
}

export const EMPTY_FORM: SettingsForm = {
  server: null,
  edits: {},
  inFlight: 0,
  settled: { kind: "idle" },
  refused: {},
  bases: {},
  changedElsewhere: [],
};

export const view = (form: SettingsForm): SettingsValues => ({ ...form.server, ...form.edits });

export const isDirty = (form: SettingsForm): boolean => Object.keys(form.edits).length > 0;

/** What a save sends. Never the snapshot: it may predate a value saved elsewhere, and sending it would undo that. */
export const changes = (form: SettingsForm): SettingsValues =>
  Object.fromEntries(Object.entries(form.edits).filter(([key]) => !form.changedElsewhere.includes(key)));

const revisionsOf = (server: SettingsValues | null): ListRevisions =>
  (server?._revisions as ListRevisions | undefined) ?? {};

/** The revision each list in `body` was edited from. */
export const baseRevisions = (form: SettingsForm, body: SettingsValues): ListRevisions =>
  Object.fromEntries(Object.keys(body).flatMap((key) => (form.bases[key] ? [[key, form.bases[key].revision]] : [])));

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const { [key]: _removed, ...rest } = record;
  return rest;
}

export const receiveServer = (form: SettingsForm, server: SettingsValues): SettingsForm => ({ ...form, server });

export function edit(form: SettingsForm, key: string, value: unknown): SettingsForm {
  const edits = { ...form.edits };
  let bases = form.bases;
  let changedElsewhere = form.changedElsewhere;
  if (form.inFlight === 0 && Object.is(value, form.server?.[key])) {
    delete edits[key];
    bases = withoutKey(bases, key);
    changedElsewhere = changedElsewhere.filter((k) => k !== key);
  } else {
    edits[key] = value;
    const revision = revisionsOf(form.server)[key];
    if (revision !== undefined && !bases[key])
      bases = { ...bases, [key]: { value: String(form.server?.[key] ?? ""), revision } };
  }
  return { ...form, edits, refused: withoutKey(form.refused, key), bases, changedElsewhere };
}

export const editMany = (form: SettingsForm, updates: SettingsValues): SettingsForm =>
  Object.entries(updates).reduce((acc, [key, value]) => edit(acc, key, value), form);

/**
 * The server answered a save of `body`. It now holds every key of `body` but the
 * refused ones, whose edits stay pending with the reason.
 */
export function saved(
  form: SettingsForm,
  body: SettingsValues,
  refusals: Refusals = {},
  revisions: ListRevisions = {},
): SettingsForm {
  const stored = Object.fromEntries(Object.entries(body).filter(([key]) => !(key in refusals)));
  const edits: SettingsValues = {};
  for (const [key, value] of Object.entries(form.edits)) {
    if (!(key in stored) || !Object.is(value, stored[key])) edits[key] = value;
  }
  // A list edited again while its save was on its way builds on the list that save stored.
  const bases: Record<string, ListSnapshot> = {};
  for (const [key, base] of Object.entries(form.bases)) {
    if (!(key in edits)) continue;
    bases[key] = key in stored && revisions[key] ? { value: String(stored[key]), revision: revisions[key] } : base;
  }
  const refused: Refusals = {};
  for (const [key, reason] of Object.entries({ ...form.refused, ...refusals })) {
    if (key in edits && !(key in stored)) refused[key] = reason;
  }
  return {
    server: {
      ...form.server,
      ...stored,
      ...(Object.keys(revisions).length > 0 ? { _revisions: { ...revisionsOf(form.server), ...revisions } } : {}),
    },
    edits,
    inFlight: form.inFlight - 1,
    settled: { kind: "saved" },
    refused,
    bases,
    changedElsewhere: form.changedElsewhere.filter((key) => key in edits),
  };
}

/**
 * A save was refused because these lists changed since their edits were made.
 * Each edit is merged into the list as it is now and waits to be sent again;
 * one that cannot merge (or, when `final`, any) stays shown but is held back.
 */
export function changedElsewhere(
  form: SettingsForm,
  current: Record<string, ListSnapshot>,
  { final = false } = {},
): SettingsForm {
  const edits = { ...form.edits };
  const bases = { ...form.bases };
  const held = new Set(form.changedElsewhere);
  const server: SettingsValues = { ...form.server, _revisions: { ...revisionsOf(form.server) } };
  for (const [key, now] of Object.entries(current)) {
    server[key] = now.value;
    (server._revisions as ListRevisions)[key] = now.revision;
    if (!(key in edits)) continue;
    const base = form.bases[key];
    const rebased = base
      ? rebaseList(base.value, String(edits[key]), now.value)
      : { value: String(edits[key]), clean: false };
    bases[key] = now;
    if (rebased.value === now.value && rebased.clean) {
      delete edits[key];
      delete bases[key];
      continue;
    }
    edits[key] = rebased.value;
    if (final || !rebased.clean) held.add(key);
  }
  return { ...form, server, edits, bases, inFlight: form.inFlight - 1, changedElsewhere: [...held] };
}

/** The held list edits go with the next save, over the lists as they are now. */
export const keepMine = (form: SettingsForm): SettingsForm => ({ ...form, changedElsewhere: [] });

/** The held list edits are dropped, leaving the lists as they were changed elsewhere. */
export function discardMine(form: SettingsForm): SettingsForm {
  const drop = (record: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(record).filter(([key]) => !form.changedElsewhere.includes(key)));
  return {
    ...form,
    edits: drop(form.edits),
    bases: drop(form.bases) as Record<string, ListSnapshot>,
    changedElsewhere: [],
  };
}

export const sending = (form: SettingsForm): SettingsForm => ({ ...form, inFlight: form.inFlight + 1 });

/** The edits the save carried stay pending. */
export const sendFailed = (form: SettingsForm, message: string): SettingsForm => ({
  ...form,
  inFlight: form.inFlight - 1,
  settled: { kind: "failed", message },
});

/** `scheduled`: a save is waiting for the typing to pause. */
export function saveStatus(form: SettingsForm, scheduled: boolean): SaveStatus {
  if (scheduled || form.inFlight > 0) return { kind: "saving" };
  if (form.changedElsewhere.length > 0) return { kind: "changedElsewhere", keys: form.changedElsewhere };
  const message = form.settled.kind === "failed" ? form.settled.message : null;
  if (Object.keys(form.refused).length > 0) return { kind: "failed", message, refused: form.refused };
  if (message === null) return form.settled.kind === "saved" ? { kind: "saved" } : { kind: "idle" };
  return isDirty(form) ? { kind: "failed", message, refused: {} } : { kind: "idle" };
}
