import { REDACTED_SECRET } from "../features/settings/settings-model";

/**
 * Three-way merge of a list setting stored as one JSON value (connections,
 * correction lists, scan profiles). `base` is the list an edit started from,
 * `mine` the edited list, `theirs` what the server holds now. What this side
 * changed is applied onto theirs: items by id, then field by field, so an
 * edit made on an old list keeps what was changed elsewhere.
 *
 * `clean` is false when both sides changed the same thing: one field to two
 * values, an item edited on one side and deleted on the other, a connection's
 * server or key, the order of the list, or a list where empty means every
 * value between empty and some values. The value
 * is then still the best merge, with this side's change winning, so the edit
 * can be shown and kept rather than lost.
 */
export interface Rebased {
  value: string;
  clean: boolean;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Item = { id: string; [key: string]: Json };
type Merged = { value: Json | undefined; clean: boolean };

const isRecord = (value: unknown): value is { [key: string]: Json } =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isItemList = (value: unknown): value is Item[] =>
  Array.isArray(value) && value.every((item) => isRecord(item) && typeof item.id === "string");
const isValueList = (value: unknown): value is Json[] =>
  Array.isArray(value) && value.every((item) => typeof item !== "object" || item === null);

// A connection's key belongs to the server it was typed for, so these change
// only together. The server shows a saved key only as the redaction marker, so a
// key replaced elsewhere looks unchanged here: a key typed here wins whenever
// the other side left the connection's server and key as they were.
const CONNECTION_IDENTITY = ["provider", "endpoint", "apiKey"];
/** Value lists where empty means every value, so empty and some values do not join as sets. */
const EMPTY_MEANS_ALL = new Set(["languages"]);

export { same as sameJson };

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => same(item, b[i]));
  if (isRecord(a) && isRecord(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].every((key) => same(a[key], b[key]));
  }
  return false;
}

function merge(base: Json | undefined, mine: Json | undefined, theirs: Json | undefined): Merged {
  if (same(mine, base)) return { value: theirs, clean: true };
  if (same(theirs, base) || same(mine, theirs)) return { value: mine, clean: true };
  if (isItemList(mine) && isItemList(theirs) && (base === undefined || isItemList(base)))
    return mergeItems(base ?? [], mine, theirs);
  if (isValueList(mine) && isValueList(theirs) && (base === undefined || isValueList(base)))
    return { value: mergeValues(base ?? [], mine, theirs), clean: true };
  if (isRecord(mine) && isRecord(theirs) && (base === undefined || isRecord(base)))
    return mergeFields(base ?? {}, mine, theirs);
  return { value: mine, clean: false };
}

function mergeFields(base: Record<string, Json>, mine: Record<string, Json>, theirs: Record<string, Json>): Merged {
  const identity = "apiKey" in mine || "apiKey" in theirs ? mergeIdentity(base, mine, theirs) : undefined;
  const value: Record<string, Json> = {};
  let clean = true;
  for (const key of new Set([...Object.keys(mine), ...Object.keys(theirs), ...Object.keys(base)])) {
    const field =
      identity && CONNECTION_IDENTITY.includes(key)
        ? { value: identity.from[key], clean: identity.clean }
        : EMPTY_MEANS_ALL.has(key)
          ? mergeEmptyMeansAll(base[key], mine[key], theirs[key])
          : merge(base[key], mine[key], theirs[key]);
    clean &&= field.clean;
    if (field.value !== undefined) value[key] = field.value;
  }
  return { value, clean };
}

function mergeIdentity(base: Record<string, Json>, mine: Record<string, Json>, theirs: Record<string, Json>) {
  const pick = (item: Record<string, Json>) => CONNECTION_IDENTITY.map((key) => item[key] ?? null);
  const [b, m, t] = [pick(base), pick(mine), pick(theirs)];
  if (same(m, b)) return { from: theirs, clean: true };
  return { from: mine, clean: same(t, b) || same(m, t) };
}

function mergeEmptyMeansAll(base: Json | undefined, mine: Json | undefined, theirs: Json | undefined): Merged {
  const all = (value: Json | undefined) => Array.isArray(value) && value.length === 0;
  const bothChanged = !same(mine, base) && !same(theirs, base) && !same(mine, theirs);
  if (bothChanged && (all(mine) !== all(base) || all(theirs) !== all(base))) return { value: mine, clean: false };
  return merge(base, mine, theirs);
}

/** Values added here join theirs; values removed here leave it. */
function mergeValues(base: Json[], mine: Json[], theirs: Json[]): Json[] {
  const removed = base.filter((value) => !mine.some((other) => same(other, value)));
  const added = mine.filter((value) => !base.some((other) => same(other, value)));
  const kept = theirs.filter((value) => !removed.some((other) => same(other, value)));
  return [...kept, ...added.filter((value) => !kept.some((other) => same(other, value)))];
}

function mergeItems(base: Item[], mine: Item[], theirs: Item[]): Merged {
  const byId = (items: Item[]) => new Map(items.map((item) => [item.id, item]));
  const [b, m, t] = [byId(base), byId(mine), byId(theirs)];
  const merged = new Map<string, Json>();
  let clean = true;
  for (const id of new Set([...t.keys(), ...m.keys()])) {
    const [was, here, there] = [b.get(id), m.get(id), t.get(id)];
    // Deleted on one side and changed on the other: this side's choice stands, but it is a conflict.
    if (was && (!here || !there)) {
      const changed = here ? !same(here, was) : !same(there, was);
      clean &&= !changed;
      if (here && changed) merged.set(id, here);
      continue;
    }
    const item = merge(was, here, there);
    clean &&= item.clean;
    if (item.value !== undefined) merged.set(id, item.value);
  }
  const moves = reorders(base, mine, theirs);
  clean &&= !(moves.here && moves.there);
  return { value: moves.here ? ordered(mine, theirs, merged) : ordered(theirs, mine, merged), clean };
}

const commonOrder = (items: Item[], ids: Set<string>) => items.filter((item) => ids.has(item.id)).map((i) => i.id);

/** Whether each side moved the items both kept, and, when both did, to a different order. */
function reorders(base: Item[], mine: Item[], theirs: Item[]) {
  const ids = new Set(
    base.map((item) => item.id).filter((id) => mine.some((i) => i.id === id) && theirs.some((i) => i.id === id)),
  );
  const [b, m, t] = [base, mine, theirs].map((items) => commonOrder(items, ids).join("\n"));
  return { here: m !== b, there: t !== b && t !== m };
}

/** `first`'s order, with items only `second` has placed after the item they follow there. */
function ordered(first: Item[], second: Item[], merged: Map<string, Json>): Json[] {
  const ids = first.map((item) => item.id).filter((id) => merged.has(id));
  second.forEach((item, index) => {
    if (!merged.has(item.id) || ids.includes(item.id)) return;
    const before = second
      .slice(0, index)
      .map((i) => i.id)
      .filter((id) => ids.includes(id))
      .pop();
    ids.splice(before === undefined ? 0 : ids.indexOf(before) + 1, 0, item.id);
  });
  return ids.map((id) => merged.get(id) as Json);
}

function parse(value: string): Json | undefined {
  try {
    return JSON.parse(value) as Json;
  } catch {
    return undefined;
  }
}

const hasSavedKey = (item: Json): item is Item & { apiKey: string } =>
  isRecord(item) &&
  typeof item.id === "string" &&
  typeof item.apiKey === "string" &&
  item.apiKey !== "" &&
  item.apiKey !== REDACTED_SECRET;

/**
 * A key this tab saved is in its base as typed, while the server shows every
 * saved key as the marker. So in the base, and on this side where it was left
 * alone, such a key counts as the marker.
 */
function asServerShows(base: Json[], mine: Json[]): [Json[], Json[]] {
  const saved = new Map(base.filter(hasSavedKey).map((item) => [item.id, item.apiKey]));
  const redact = (item: Json): Json =>
    isRecord(item) && typeof item.id === "string" && saved.has(item.id) && item.apiKey === saved.get(item.id)
      ? { ...item, apiKey: REDACTED_SECRET }
      : item;
  return [base.map(redact), mine.map(redact)];
}

export function rebaseList(base: string, mine: string, theirs: string): Rebased {
  const [b, m, t] = [parse(base), parse(mine), parse(theirs)];
  if (!Array.isArray(b) || !Array.isArray(m) || !Array.isArray(t)) return { value: mine, clean: false };
  const result = merge(...asServerShows(b, m), t);
  return { value: JSON.stringify(result.value ?? []), clean: result.clean };
}
