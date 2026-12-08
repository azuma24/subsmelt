import test from "node:test";
import assert from "node:assert/strict";
import { dashboardHref, openingStatus, parseDashboardParams } from "./dashboard-params";

const parse = (query: string) => parseDashboardParams(new URLSearchParams(query));

test("an empty query is the whole library with no filter chosen", () => {
  assert.deepEqual(parse(""), { view: "files", status: null, sort: "name-asc", folder: "", language: "" });
});

test("known values are read from the query", () => {
  assert.deepEqual(parse("status=error&sort=date-desc&folder=Serenity&lang=jpn"), {
    view: "files",
    status: "error",
    sort: "date-desc",
    folder: "Serenity",
    language: "jpn",
  });
  assert.equal(parse("status=needsTranscription").status, "needsTranscription");
  assert.equal(parse("status=manual").status, "manual");
  assert.equal(parse("view=transcriptions").view, "transcriptions");
});

test("links from the removed views and filters open the status that shows the same files", () => {
  assert.equal(parse("filter=needsTranscription").status, "needsTranscription");
  assert.equal(parse("filter=missingLanguage").status, "notQueued");
  assert.equal(parse("filter=inProgress").status, "queue");
  assert.equal(parse("filter=error&status=done").status, "done");
  for (const status of ["pending", "translating", "queue"]) assert.equal(parse(`status=${status}`).status, "queue");
  assert.equal(parse("status=skipped").status, "done", "a skipped language is one already translated");
  assert.deepEqual(parse("view=jobs&rows=files"), parse(""), "the old view and row layout switches mean nothing now");
});

test("unknown values fall back to the defaults", () => {
  assert.deepEqual(parse("filter=bogus&status=ERROR&sort=size&view=queue"), {
    view: "files",
    status: null,
    sort: "name-asc",
    folder: "",
    language: "",
  });
});

test("hrefs omit defaults and parse back to the state they were built from", () => {
  assert.equal(dashboardHref({}), "/");
  assert.equal(dashboardHref({ status: null, sort: "name-asc", folder: "", language: "" }), "/");
  assert.equal(dashboardHref({ status: "error" }), "/?status=error");
  assert.equal(dashboardHref({ status: "error", language: "jpn" }), "/?status=error&lang=jpn");
  assert.equal(dashboardHref({ view: "files" }), "/");
  assert.equal(dashboardHref({ view: "transcriptions" }), "/?view=transcriptions");
  const state = {
    view: "files",
    status: "notQueued",
    sort: "date-asc",
    folder: "AnKor/Tutorials",
    language: "zh-TW",
  } as const;
  assert.deepEqual(parse(dashboardHref(state).slice(2)), state);
});

test("a folder is read from the query without stray slashes, and omitted when it is the whole library", () => {
  assert.equal(parse("folder=/AnKor/Tutorials/").folder, "AnKor/Tutorials");
  assert.equal(parse("folder=").folder, "");
  assert.equal(parse("folder=all").folder, "");
  assert.equal(parse("folder=/all/").folder, "");
  assert.equal(dashboardHref({ folder: "" }), "/");
  assert.equal(dashboardHref({ folder: "AnKor" }), "/?folder=AnKor");
});

test("a folder named all has a distinct, round-trippable scope", () => {
  const href = dashboardHref({ folder: "all" });
  assert.equal(href, "/?folder=all&folderScope=path");
  assert.equal(parse(href.slice(2)).folder, "all");
  assert.equal(parse("folder=all%2Fsubfolder").folder, "all/subfolder");
});

test("with no filter chosen the Library opens on the Queue while a file has work in it, else on All", () => {
  assert.equal(openingStatus(null, 3), "queue");
  assert.equal(openingStatus(null, 0), "all");
});

test("a chosen filter, All included, stays put in the link whatever the queue holds", () => {
  assert.equal(dashboardHref({ status: "all" }), "/?status=all");
  assert.equal(parse("status=all").status, "all");
  assert.equal(openingStatus("all", 3), "all");
  assert.equal(openingStatus("done", 0), "done");
});
