import test from "node:test";
import assert from "node:assert/strict";
import { rebaseList } from "./list-merge.js";

const REDACTED = "__SUBSMELT_SECRET_REDACTED__";
const json = (value: unknown) => JSON.stringify(value);
const connection = (id: string, label: string, apiKey = "") => ({
  id,
  label,
  provider: "openai",
  apiKey,
  model: "m",
  endpoint: "",
  enabled: true,
  order: 0,
});
const rule = (id: string, find: string, replace: string) => ({ id, find, replace, enabled: true, languages: [] });
const list = (id: string, name: string, rules: object[], paths = [""]) => ({ id, name, enabled: true, paths, rules });

test("a rename made on an old list keeps a connection and its key added since", () => {
  const base = json([connection("a", "Local")]);
  const mine = json([connection("a", "Renamed here")]);
  const theirs = json([connection("a", "Local"), connection("b", "Paid cloud", REDACTED)]);
  const result = rebaseList(base, mine, theirs);
  assert.equal(result.clean, true);
  assert.deepEqual(JSON.parse(result.value), [
    connection("a", "Renamed here"),
    connection("b", "Paid cloud", REDACTED),
  ]);
});

test("a rule edited on an old list neither brings back a deleted rule nor undoes another rule's change", () => {
  const three = [rule("r1", "Serenity", "Sereniti"), rule("r2", "Anchor", "AnKor"), rule("r3", "Kappa", "Cappa")];
  const base = json([list("l1", "Names", three)]);
  const mine = json([list("l1", "Names", [rule("r1", "Serenity", "Mine"), three[1], three[2]])]);
  const theirs = json([list("l1", "Names elsewhere", [three[0], rule("r2", "Anchor", "Elsewhere")])]);
  const result = rebaseList(base, mine, theirs);
  assert.equal(result.clean, true);
  assert.deepEqual(JSON.parse(result.value), [
    list("l1", "Names elsewhere", [rule("r1", "Serenity", "Mine"), rule("r2", "Anchor", "Elsewhere")]),
  ]);
});

test("the same field changed both here and elsewhere does not merge, and the result keeps this side's value", () => {
  const base = json([connection("a", "Local")]);
  const result = rebaseList(base, json([connection("a", "Mine")]), json([connection("a", "Theirs")]));
  assert.equal(result.clean, false);
  assert.equal(JSON.parse(result.value)[0].label, "Mine");
});

test("an item edited here but deleted elsewhere does not merge, and the result still holds the edit", () => {
  const base = json([connection("a", "Local"), connection("b", "Cloud")]);
  const mine = json([connection("a", "Local"), connection("b", "Cloud edited", "sk-typed")]);
  const theirs = json([connection("a", "Local")]);
  const result = rebaseList(base, mine, theirs);
  assert.equal(result.clean, false);
  assert.deepEqual(JSON.parse(result.value), [connection("a", "Local"), connection("b", "Cloud edited", "sk-typed")]);
});

test("an item deleted here but edited elsewhere does not merge", () => {
  const base = json([connection("a", "Local"), connection("b", "Cloud")]);
  const result = rebaseList(
    base,
    json([connection("a", "Local")]),
    json([connection("a", "Local"), connection("b", "Renamed")]),
  );
  assert.equal(result.clean, false);
});

test("an item deleted here and untouched elsewhere is deleted, beside an item added elsewhere", () => {
  const base = json([connection("a", "Local"), connection("b", "Cloud")]);
  const theirs = json([connection("a", "Local"), connection("b", "Cloud"), connection("c", "New")]);
  const result = rebaseList(base, json([connection("a", "Local")]), theirs);
  assert.equal(result.clean, true);
  assert.deepEqual(JSON.parse(result.value), [connection("a", "Local"), connection("c", "New")]);
});

test("an item added here keeps its place after the item before it", () => {
  const base = json([connection("a", "A"), connection("b", "B")]);
  const mine = json([connection("a", "A"), connection("new", "New"), connection("b", "B")]);
  const theirs = json([connection("z", "Z"), connection("a", "A"), connection("b", "B")]);
  const result = rebaseList(base, mine, theirs);
  assert.equal(result.clean, true);
  assert.deepEqual(
    JSON.parse(result.value).map((c: { id: string }) => c.id),
    ["z", "a", "new", "b"],
  );
});

test("folders switched on here and elsewhere are both kept, and one switched off here goes", () => {
  const base = json([list("l1", "Names", [], ["", "Old"])]);
  const mine = json([list("l1", "Names", [], ["", "Mine"])]);
  const theirs = json([list("l1", "Names", [], ["", "Old", "Theirs"])]);
  const result = rebaseList(base, mine, theirs);
  assert.equal(result.clean, true);
  assert.deepEqual(JSON.parse(result.value)[0].paths, ["", "Theirs", "Mine"]);
});

test("a key typed here survives a list that comes back with saved keys redacted", () => {
  const base = json([connection("a", "Cloud", "sk-saved-here")]);
  const mine = json([connection("a", "Cloud", "sk-new")]);
  const theirs = json([connection("a", "Cloud", REDACTED), connection("b", "Other")]);
  const result = rebaseList(base, mine, theirs);
  assert.equal(result.clean, true);
  assert.equal(JSON.parse(result.value)[0].apiKey, "sk-new");
});

test("a list moved here keeps its new order when nothing was moved elsewhere", () => {
  const base = json([connection("a", "A"), connection("b", "B")]);
  const mine = json([connection("b", "B"), connection("a", "A")]);
  const theirs = json([connection("a", "A renamed"), connection("b", "B")]);
  const result = rebaseList(base, mine, theirs);
  assert.equal(result.clean, true);
  assert.deepEqual(
    JSON.parse(result.value).map((c: { label: string }) => c.label),
    ["B", "A renamed"],
  );
});

test("a value that is not a list does not merge, and the result is this side's", () => {
  const result = rebaseList("[]", "not json", "[]");
  assert.deepEqual(result, { clean: false, value: "not json" });
});

const cloud = (fields: object = {}) => ({
  id: "a",
  label: "Cloud",
  provider: "local",
  endpoint: "http://s1:1/v1",
  apiKey: "",
  model: "m",
  ...fields,
});
const ruleFor = (languages: string[]) => ({
  id: "l1",
  name: "N",
  enabled: true,
  paths: [""],
  rules: [{ id: "r1", find: "a", replace: "b", languages }],
});

test("a key typed over a saved key, which GET shows redacted, is kept beside a connection added elsewhere", () => {
  const result = rebaseList(
    json([cloud({ apiKey: REDACTED })]),
    json([cloud({ apiKey: "sk-new" })]),
    json([cloud({ apiKey: REDACTED }), cloud({ id: "b" })]),
  );
  assert.equal(result.clean, true);
  assert.deepEqual(JSON.parse(result.value), [cloud({ apiKey: "sk-new" }), cloud({ id: "b" })]);
});

test("a key typed over a saved key is kept when the same connection's model changed elsewhere", () => {
  const result = rebaseList(
    json([cloud({ apiKey: REDACTED })]),
    json([cloud({ apiKey: "sk-new", label: "Mine" })]),
    json([cloud({ apiKey: REDACTED, model: "other" })]),
  );
  assert.equal(result.clean, true);
  assert.deepEqual(JSON.parse(result.value), [cloud({ apiKey: "sk-new", label: "Mine", model: "other" })]);
});

test("a key typed for one address is held, and never sent with an address changed elsewhere", () => {
  const result = rebaseList(
    json([cloud()]),
    json([cloud({ apiKey: "sk-for-s1" })]),
    json([cloud({ endpoint: "http://s2:2/v1" })]),
  );
  assert.equal(result.clean, false);
  assert.deepEqual(JSON.parse(result.value), [cloud({ apiKey: "sk-for-s1" })]);
});

test("a key typed here while another key was saved elsewhere for the same connection is held", () => {
  const result = rebaseList(json([cloud()]), json([cloud({ apiKey: "sk-mine" })]), json([cloud({ apiKey: REDACTED })]));
  assert.equal(result.clean, false);
  assert.equal(JSON.parse(result.value)[0].apiKey, "sk-mine");
});

test("a provider and key changed here, with the address changed elsewhere, are held together", () => {
  const mine = cloud({ provider: "openai", endpoint: "", apiKey: "sk-openai" });
  const result = rebaseList(json([cloud()]), json([mine]), json([cloud({ endpoint: "http://s2:2/v1", label: "T" })]));
  assert.equal(result.clean, false);
  assert.deepEqual(JSON.parse(result.value), [{ ...mine, label: "T" }]);
});

test("an address changed elsewhere is taken with its key, and a rename here is kept", () => {
  const result = rebaseList(
    json([cloud({ apiKey: REDACTED })]),
    json([cloud({ apiKey: REDACTED, label: "Mine" })]),
    json([cloud({ apiKey: REDACTED, endpoint: "http://s2:2/v1" })]),
  );
  assert.equal(result.clean, true);
  assert.deepEqual(JSON.parse(result.value), [cloud({ apiKey: REDACTED, endpoint: "http://s2:2/v1", label: "Mine" })]);
});

test("a key cleared here is cleared, beside a rename made elsewhere", () => {
  const result = rebaseList(
    json([cloud({ apiKey: REDACTED })]),
    json([cloud({ apiKey: "" })]),
    json([cloud({ apiKey: REDACTED, label: "T" })]),
  );
  assert.equal(result.clean, true);
  assert.deepEqual(JSON.parse(result.value), [cloud({ label: "T" })]);
});

test("a label changed here and elsewhere does not merge, even when the other label is the redaction text", () => {
  const result = rebaseList(
    json([cloud({ label: "A" })]),
    json([cloud({ label: "B" })]),
    json([cloud({ label: REDACTED })]),
  );
  assert.equal(result.clean, false);
  assert.equal(JSON.parse(result.value)[0].label, "B");
});

test("a rule's languages cleared to every language here, and added to elsewhere, do not merge", () => {
  const result = rebaseList(json([ruleFor(["en"])]), json([ruleFor([])]), json([ruleFor(["en", "de"])]));
  assert.equal(result.clean, false);
  assert.deepEqual(JSON.parse(result.value)[0].rules[0].languages, []);
});

test("a rule's languages narrowed from every language here, and narrowed elsewhere too, do not merge", () => {
  const result = rebaseList(json([ruleFor([])]), json([ruleFor(["en"])]), json([ruleFor(["de"])]));
  assert.equal(result.clean, false);
  assert.deepEqual(JSON.parse(result.value)[0].rules[0].languages, ["en"]);
});

test("a rule's languages added to on both sides are both kept", () => {
  const result = rebaseList(json([ruleFor(["en"])]), json([ruleFor(["en", "ja"])]), json([ruleFor(["en", "de"])]));
  assert.equal(result.clean, true);
  assert.deepEqual(JSON.parse(result.value)[0].rules[0].languages, ["en", "de", "ja"]);
});

test("a list moved here and moved differently elsewhere does not merge, and the result keeps this side's order", () => {
  const [a, b, c] = ["a", "b", "c"].map((id) => cloud({ id }));
  const result = rebaseList(json([a, b, c]), json([c, a, b]), json([b, a, c]));
  assert.equal(result.clean, false);
  assert.deepEqual(
    JSON.parse(result.value).map((item: { id: string }) => item.id),
    ["c", "a", "b"],
  );
});

test("a key this tab saved and left alone goes with an address changed elsewhere, as the key saved there", () => {
  const result = rebaseList(
    json([cloud({ apiKey: "sk-saved-here" })]),
    json([cloud({ apiKey: "sk-saved-here", label: "Mine" })]),
    json([cloud({ apiKey: REDACTED, endpoint: "http://s2:2/v1" })]),
  );
  assert.equal(result.clean, true);
  assert.deepEqual(JSON.parse(result.value), [cloud({ apiKey: REDACTED, endpoint: "http://s2:2/v1", label: "Mine" })]);
});
