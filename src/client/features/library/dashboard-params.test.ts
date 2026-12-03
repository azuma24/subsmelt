import test from "node:test";
import assert from "node:assert/strict";
import { dashboardHref, openingStatus, parseDashboardParams } from "./dashboard-params";

const parse = (query: string) => parseDashboardParams(new URLSearchParams(query));

test("an empty query is the Jobs view with no filter chosen", () => {
  assert.deepEqual(parse(""), { view: "jobs", status: null, rows: "jobs", sort: "name-asc", folder: "" });
});

test("known values are read from the query", () => {
  assert.deepEqual(parse("view=jobs&status=error"), {
    view: "jobs",
    status: "error",
    rows: "jobs",
    sort: "name-asc",
    folder: "",
  });
  assert.deepEqual(parse("view=transcriptions"), {
    view: "transcriptions",
    status: null,
    rows: "jobs",
    sort: "name-asc",
    folder: "",
  });
  assert.deepEqual(parse("status=needsTranscription"), {
    view: "jobs",
    status: "needsTranscription",
    rows: "jobs",
    sort: "name-asc",
    folder: "",
  });
});

test("links to the removed Files view open the Jobs status that shows the same work", () => {
  assert.deepEqual(parse("view=files"), {
    view: "jobs",
    status: null,
    rows: "files",
    sort: "name-asc",
    folder: "",
  });
  assert.deepEqual(parse("filter=needsTranscription"), {
    view: "jobs",
    status: "needsTranscription",
    rows: "jobs",
    sort: "name-asc",
    folder: "",
  });
  assert.deepEqual(parse("filter=missingLanguage"), {
    view: "jobs",
    status: "notQueued",
    rows: "jobs",
    sort: "name-asc",
    folder: "",
  });
  assert.deepEqual(parse("filter=inProgress"), {
    view: "jobs",
    status: "queue",
    rows: "jobs",
    sort: "name-asc",
    folder: "",
  });
  assert.deepEqual(parse("filter=error&status=done"), {
    view: "jobs",
    status: "done",
    rows: "jobs",
    sort: "name-asc",
    folder: "",
  });
});

test("unknown values fall back to the defaults", () => {
  assert.deepEqual(parse("view=activity&filter=bogus&status=ERROR"), {
    view: "jobs",
    status: null,
    rows: "jobs",
    sort: "name-asc",
    folder: "",
  });
});

test("hrefs omit defaults", () => {
  assert.equal(dashboardHref({}), "/");
  assert.equal(dashboardHref({ view: "jobs", status: null, rows: "jobs" }), "/");
  assert.equal(dashboardHref({ view: "jobs", status: "error", rows: "jobs" }), "/?status=error");
  assert.equal(dashboardHref({ view: "transcriptions" }), "/?view=transcriptions");
  assert.equal(dashboardHref({ rows: "files" }), "/?rows=files");
});

test("an href parses back to the state it was built from", () => {
  const state = {
    view: "transcriptions",
    status: "notQueued",
    rows: "files",
    sort: "name-asc",
    folder: "AnKor/Tutorials",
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

test("file sort is validated and round-trips in links", () => {
  assert.equal(parse("rows=files&sort=date-asc").sort, "date-asc");
  assert.equal(parse("sort=invalid").sort, "name-asc");
  assert.equal(dashboardHref({ rows: "files", sort: "name-desc" }), "/?rows=files&sort=name-desc");
  assert.equal(dashboardHref({ sort: "name-asc" }), "/");
});

test("links to the old Pending and Translating filters open the Queue", () => {
  for (const status of ["pending", "translating", "queue"]) {
    assert.equal(parse(`status=${status}`).status, "queue", status);
  }
  assert.equal(dashboardHref({ status: "queue" }), "/?status=queue");
});

test("with no filter chosen the Library opens on the Queue while it has work, else on All", () => {
  assert.equal(openingStatus(null, 3), "queue");
  assert.equal(openingStatus(null, 0), "all");
});

test("a chosen filter, All included, stays put in the link whatever the queue holds", () => {
  assert.equal(dashboardHref({ status: "all" }), "/?status=all");
  assert.equal(parse("status=all").status, "all");
  assert.equal(openingStatus("all", 3), "all");
  assert.equal(openingStatus("done", 0), "done");
});
