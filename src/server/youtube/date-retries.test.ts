import "../scratch-state.fixtures.js";
import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import type { Backfill, YoutubePlaylist } from "./playlists.js";
import type { PlaylistSyncState } from "../../shared/youtube.js";
import { YoutubeStore } from "./store.js";
import {
  changeBackfill,
  changeChannelContent,
  retryWaitingDates,
  syncPlaylist,
  type DateRetryDeps,
  type FlatListing,
} from "./sync.js";
import { pendingUndo, undoBackfillChange } from "./backfill-undo.js";

const PL = "PL-Smx9IA029hG4XKsjwo6psQhtDfsosa8";
const DEC = new Date("2026-12-08T10:00:00.000Z");
const hour = (n: number) => new Date(DEC.getTime() + n * 3_600_000);
const follow = (backfill: Backfill): YoutubePlaylist => ({
  id: PL,
  title: "AI",
  youtubeTitle: "AI",
  name: null,
  folder: "AI",
  enabled: true,
  mode: "auto",
  backfill,
  media: { type: "audio", format: "m4a" },
  captions: "prefer_youtube",
  subtitleTaskIds: [],
  checkEveryMinutes: 60,
  include: { shorts: false, live: false },
  secondBrainExport: false,
});
const since = (date: string) => follow({ kind: "posted_since", date });
const vid = (n: number) => `v${String(n).padStart(10, "0")}`;
const listing = (dates: (string | null)[]): FlatListing => ({
  id: PL,
  title: "AI",
  channel: "Ada",
  availability: "unlisted",
  playlistCount: dates.length,
  entries: dates.map((publishedAt, i) => ({
    videoId: vid(i),
    title: `Video ${i}`,
    channel: "Chan",
    durationS: 600,
    publishedAt,
    position: i + 1,
  })),
});
const state = (store: YoutubeStore, n: number) => {
  const v = store.getVideo(vid(n))!;
  return v.skip_kind ? `${v.status}:${v.skip_kind}` : v.status;
};
const tally = (store: YoutubeStore) => {
  const out: Record<string, number> = {};
  for (const v of store.playlistVideos(PL)) {
    const key = v.skip_kind ? `${v.status}:${v.skip_kind}` : v.status;
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
};

/** A deferred lookup: `entered` resolves once the lookup is waiting, `release` lets it answer. */
function gatedLookup(answer: (id: string) => string | null) {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const waiting = new Promise<void>((resolve) => (entered = resolve));
  const lookup = async (id: string) => {
    entered();
    await gate;
    return answer(id);
  };
  return { lookup, release, entered: waiting };
}

/** A followed playlist whose saved filter and change lock the test controls, as the routes do. */
function savedFollow(store: YoutubeStore, playlist: YoutubePlaylist) {
  const saved = { playlist, changing: false };
  const retryDeps = (exactUploadDate: DateRetryDeps["exactUploadDate"], now: Date): DateRetryDeps => ({
    exactUploadDate,
    now: () => now,
    currentPlaylist: () => saved.playlist,
    changingFilter: () => saved.changing,
  });
  /** What POST /backfill does: hold the lock, apply the change, then save the new filter. */
  const change = async (to: Backfill, exactUploadDate: DateRetryDeps["exactUploadDate"], now: Date) => {
    saved.changing = true;
    try {
      const result = await changeBackfill(store, saved.playlist, to, { exactUploadDate, now: () => now });
      saved.playlist = { ...saved.playlist, backfill: to };
      return result;
    } finally {
      saved.changing = false;
    }
  };
  /** An hourly check: the listing, then, unless it was the first, the upload-date retries under the saved follow. */
  const check = async (list: FlatListing, exactUploadDate: DateRetryDeps["exactUploadDate"], now: Date) => {
    const first = !store.getSyncState(PL).firstSyncAt;
    await syncPlaylist(store, saved.playlist, { listPlaylist: async () => list, exactUploadDate, now: () => now });
    if (!first) await retryWaitingDates(store, PL, retryDeps(exactUploadDate, now));
  };
  return { saved, retryDeps, change, check };
}

test("videos YouTube never dates cannot starve the undated videos listed after them", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  const f = savedFollow(store, since("2026-09-01"));
  // 30 undated videos. YouTube never dates the first 20 (members-only, say); the last 10 are datable.
  const list = listing(Array.from({ length: 30 }, () => null));
  await f.check(list, async () => null, DEC);
  assert.deepEqual(tally(store), { "skipped:date_unknown": 30 });

  const datable = async (id: string) => (Number(id.slice(1)) >= 20 ? "2026-11-01" : null);
  let datedBy: number | null = null;
  for (let h = 1; h <= 48 && datedBy === null; h++) {
    await f.check(list, datable, hour(h));
    if (tally(store).queued === 10) datedBy = h;
  }
  assert.ok(datedBy !== null && datedBy <= 3, `the 10 datable videos are dated by the third check, not ${datedBy}`);
  assert.deepEqual(tally(store), { "skipped:date_unknown": 20, queued: 10 });
});

test("a video whose upload date YouTube never gives is asked less and less often, down to once a week", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  const f = savedFollow(store, since("2026-09-01"));
  const list = listing(Array.from({ length: 30 }, () => null));
  await f.check(list, async () => null, DEC);

  const askedAt = new Map<string, number[]>();
  const ask = (h: number) => async (id: string) => {
    askedAt.set(id, [...(askedAt.get(id) ?? []), h]);
    return Number(id.slice(1)) >= 20 ? "2026-11-01" : null;
  };
  for (let h = 1; h <= 48; h++) await f.check(list, ask(h), hour(h));
  assert.deepEqual(askedAt.get(vid(0)), [1, 2, 4, 8, 16, 32], "an hour after the first miss, doubling each time");
  const lookups = [...askedAt.values()].reduce((sum, hours) => sum + hours.length, 0);
  assert.ok(lookups <= 150, `48 checks made ${lookups} lookups, not 20 an hour`);

  // Two months of checks every 12 hours: the wait stops growing at a week.
  const later: number[] = [];
  for (let h = 60; h <= 60 * 24; h += 12)
    await f.check(
      list,
      async (id) => {
        if (id === vid(0)) later.push(h);
        return null;
      },
      hour(h),
    );
  const gaps = later.slice(1).map((h, i) => h - later[i]);
  assert.ok(gaps.length >= 4, `still asked now and then: ${later}`);
  assert.ok(
    gaps.every((gap) => gap <= 7 * 24 + 12),
    `never more than a week apart: ${gaps}`,
  );
  assert.ok(
    gaps.slice(-2).every((gap) => gap >= 7 * 24 - 12),
    `a week apart at the end: ${gaps}`,
  );
});

test("a check while a filter change is being applied leaves its waiting videos to the change", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  const f = savedFollow(store, since("2026-09-01"));
  // Video 0 has no listed date; video 1 is listed 20 Oct, inside the lookup band of a 1 Nov cutoff.
  const list = listing([null, "2026-10-20"]);
  await f.check(list, async () => null, DEC);
  assert.deepEqual([state(store, 0), state(store, 1)], ["skipped:date_unknown", "queued"]);

  // The user narrows to Posted since 1 Nov. The change needs video 0's and video 1's exact dates.
  const slow = gatedLookup((id) => (id === vid(0) ? "2026-09-18" : "2026-10-19"));
  const change = f.change({ kind: "posted_since", date: "2026-11-01" }, slow.lookup, hour(1));
  await slow.entered;

  // Meanwhile the hourly check runs under the filter still saved.
  const asked: string[] = [];
  const lookup = async (id: string) => {
    asked.push(id);
    return "2026-09-18";
  };
  await syncPlaylist(store, f.saved.playlist, {
    listPlaylist: async () => list,
    exactUploadDate: lookup,
    now: () => hour(1),
  });
  await retryWaitingDates(store, PL, f.retryDeps(lookup, hour(1)));
  assert.deepEqual(asked, [], "no date is looked up for the filter being replaced");
  assert.equal(state(store, 0), "skipped:date_unknown");

  slow.release();
  assert.deepEqual(await change, { kept: 0, released: 0, skipped: 1 });
  assert.deepEqual([state(store, 0), state(store, 1)], ["skipped:before_start", "skipped:before_start"]);
});

test("date retries a filter change overtakes decide nothing", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  const f = savedFollow(store, since("2026-09-01"));
  const list = listing([null, "2026-10-20"]);
  await f.check(list, async () => null, DEC);

  // The hourly check's retry waits on YouTube for video 0, uploaded 18 Sep.
  const slow = gatedLookup(() => "2026-09-18");
  const checking = f.check(list, slow.lookup, hour(1));
  await slow.entered;

  // The user narrows to Posted since 1 Nov meanwhile, and the change finishes first.
  const lookup = async (id: string) => (id === vid(0) ? null : "2026-10-19");
  assert.deepEqual(await f.change({ kind: "posted_since", date: "2026-11-01" }, lookup, hour(1)), {
    kept: 0,
    released: 0,
    skipped: 1,
  });
  slow.release();
  await checking;
  assert.equal(state(store, 0), "skipped:date_unknown", "not released under the filter the change replaced");

  await f.check(list, async () => "2026-09-18", hour(2));
  assert.equal(state(store, 0), "skipped:before_start", "the next check decides it under the saved filter");
});

test("a check while a widening filter change is applied leaves the video the new filter keeps to the change", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  const f = savedFollow(store, since("2026-11-01"));
  const list = listing([null, "2026-08-20"]);
  await f.check(list, async () => null, DEC);
  assert.equal(state(store, 0), "skipped:date_unknown");

  const slow = gatedLookup(() => "2026-09-18");
  const change = f.change({ kind: "posted_since", date: "2026-09-01" }, slow.lookup, hour(1));
  await slow.entered;
  await f.check(list, async () => "2026-09-18", hour(1));
  await retryWaitingDates(
    store,
    PL,
    f.retryDeps(async () => "2026-09-18", hour(1)),
  );
  slow.release();
  assert.deepEqual(await change, { kept: 0, released: 1, skipped: 0 });
  assert.equal(state(store, 0), "queued", "uploaded 18 Sep, which the new filter keeps");
  assert.equal(pendingUndo(store, PL, hour(4).toISOString())?.queued, 1, "and the Undo covers it");
});

test("date retries an Undo overtakes decide nothing", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  const f = savedFollow(store, since("2026-11-01"));
  // Video 0 has no listed date; video 1 is listed 20 Sep.
  const list = listing([null, "2026-09-20"]);
  await f.check(list, async () => null, DEC);
  assert.deepEqual([state(store, 0), state(store, 1)], ["skipped:date_unknown", "skipped:before_start"]);

  // Widening to 1 Aug releases video 1; video 0's date is still unknown, so it keeps waiting.
  await f.change({ kind: "posted_since", date: "2026-08-01" }, async () => null, hour(1));
  assert.deepEqual([state(store, 0), state(store, 1)], ["skipped:date_unknown", "queued"]);

  // The next check's retry finds video 0 went up 18 Sep, which the new filter keeps, but the user undoes first.
  const slow = gatedLookup(() => "2026-09-18");
  const checking = f.check(list, slow.lookup, hour(2));
  await slow.entered;
  const undone = undoBackfillChange(store, PL, hour(2).toISOString());
  assert.deepEqual(undone, { from: { kind: "posted_since", date: "2026-11-01" }, skipped: 1 });
  f.saved.playlist = { ...f.saved.playlist, backfill: undone!.from };
  slow.release();
  await checking;
  assert.deepEqual(
    [state(store, 0), state(store, 1)],
    ["skipped:date_unknown", "skipped:before_start"],
    "nothing downloads under the filter the Undo took back",
  );
});

test("a date lookup YouTube refuses after the listing leaves the check successful and its new videos queued", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  const f = savedFollow(store, since("2026-09-01"));
  await f.check(listing([null]), async () => null, DEC);
  const refused = async () => {
    throw new Error("ERROR: HTTP Error 429: Too Many Requests");
  };
  await syncPlaylist(store, since("2026-09-01"), {
    listPlaylist: async () => listing([null, "2026-12-08"]),
    exactUploadDate: refused,
    now: () => hour(1),
  });
  assert.equal(state(store, 1), "queued");
  assert.equal(store.getSyncState(PL).lastError, null);
  assert.equal(state(store, 0), "skipped:date_unknown");
});

test("Undo returns a video the change left waiting for its date to before the start, where it was", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  const f = savedFollow(store, follow({ kind: "none" }));
  // Under None both are left out. Video 0 is listed 5 Nov, near a 1 Nov cutoff; video 1 is listed 1 Dec.
  const list = listing(["2026-11-05", "2026-12-01"]);
  await f.check(list, async () => null, DEC);
  assert.deepEqual([state(store, 0), state(store, 1)], ["skipped:before_start", "skipped:before_start"]);

  const change = await changeBackfill(
    store,
    follow({ kind: "none" }),
    { kind: "posted_since", date: "2026-11-01" },
    { exactUploadDate: async () => null, now: () => hour(1) },
  );
  assert.deepEqual(change, { kept: 0, released: 1, skipped: 0 });
  assert.deepEqual([state(store, 0), state(store, 1)], ["skipped:date_unknown", "queued"]);

  assert.deepEqual(undoBackfillChange(store, PL, hour(2).toISOString()), { from: { kind: "none" }, skipped: 1 });
  assert.deepEqual([state(store, 0), state(store, 1)], ["skipped:before_start", "skipped:before_start"]);
  assert.equal(store.unconfirmedDates(PL), 0);
});

const october = (n: number) => Array.from({ length: n }, (_, i) => `2026-10-${String(1 + (i % 28)).padStart(2, "0")}`);
const exactFrom = (dates: (string | null)[]) => async (id: string) => dates[Number(id.slice(1))] ?? null;

test("Undo also returns the videos the date retries released under the change", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  // 40 videos from October, and video 40, whose exact date 31 Oct the first check already knows.
  const dates = [...october(40), "2026-10-31"];
  const f = savedFollow(store, since("2026-11-01"));
  await f.check(listing(dates), async (id) => (id === vid(40) ? "2026-10-31" : null), DEC);

  await f.change({ kind: "posted_since", date: "2026-10-01" }, async () => null, hour(1));
  assert.equal(pendingUndo(store, PL, hour(4).toISOString())?.queued, 1);
  await f.check(listing(dates), exactFrom(dates), hour(2));
  assert.equal(
    pendingUndo(store, PL, hour(4).toISOString())?.queued,
    21,
    "the 20 videos the retries released count toward the Undo",
  );

  assert.deepEqual(undoBackfillChange(store, PL, hour(2).toISOString()), {
    from: { kind: "posted_since", date: "2026-11-01" },
    skipped: 21,
  });
  assert.deepEqual(tally(store), { "skipped:before_start": 41 });
});

test("a change that releases nothing offers no Undo, also once the retries release the videos it left waiting", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  const dates = october(40);
  const f = savedFollow(store, since("2026-11-01"));
  await f.check(listing(dates), async () => null, DEC);
  assert.deepEqual(tally(store), { "skipped:before_start": 40 });

  // Posted since 1 Oct while YouTube answers no lookup: nothing moves to the queue yet.
  const change = await f.change({ kind: "posted_since", date: "2026-10-01" }, async () => null, hour(1));
  assert.deepEqual(change, { kept: 0, released: 0, skipped: 0 });
  for (const h of [2, 3]) await f.check(listing(dates), exactFrom(dates), hour(h));
  assert.deepEqual(tally(store), { queued: 40 });
  assert.equal(pendingUndo(store, PL, hour(4).toISOString()), null);
  assert.equal(undoBackfillChange(store, PL, hour(3).toISOString()), null);
});

test("a tightening change offers no Undo, and its filter and videos stay as the retries decide them", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  // Posted since 1 Nov. Videos 0 and 1 have no listed date and YouTube answers nothing at first; video 2 is kept.
  const f = savedFollow(store, since("2026-11-01"));
  const list = listing([null, null, "2026-11-25"]);
  await f.check(list, async () => null, DEC);
  assert.deepEqual(
    [0, 1, 2].map((n) => state(store, n)),
    ["skipped:date_unknown", "skipped:date_unknown", "queued"],
  );

  await f.change({ kind: "posted_since", date: "2026-12-01" }, async () => null, hour(1));
  assert.equal(pendingUndo(store, PL, hour(4).toISOString()), null);
  // YouTube answers again: video 0 went up 10 Nov, video 1 on 5 Dec.
  await f.check(list, exactFrom(["2026-11-10", "2026-12-05"]), hour(2));
  assert.equal(pendingUndo(store, PL, hour(4).toISOString()), null, "the retries' releases belong to no Undo");
  assert.equal(undoBackfillChange(store, PL, hour(2).toISOString()), null);
  assert.deepEqual(f.saved.playlist.backfill, { kind: "posted_since", date: "2026-12-01" });
  assert.deepEqual(
    [0, 1, 2].map((n) => state(store, n)),
    ["skipped:before_start", "queued", "skipped:before_start"],
  );
});

test("a tightening change past the lookup cap leaves no video queued; the retries decide the ones it could not ask about", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  // Followed with All: 30 videos YouTube lists as 8 Nov that really went up 20 Oct.
  const f = savedFollow(store, follow({ kind: "all" }));
  const list = listing(Array.from({ length: 30 }, () => "2026-11-08"));
  await f.check(list, async () => null, DEC);
  assert.deepEqual(tally(store), { queued: 30 });

  let asked = 0;
  const youtube = async () => {
    asked += 1;
    return "2026-10-20";
  };
  await f.change({ kind: "posted_since", date: "2026-11-01" }, youtube, hour(1));
  assert.equal(tally(store).queued, undefined, "no video from before the cutoff stays queued");
  assert.deepEqual(tally(store), { "skipped:before_start": 20, "skipped:date_unknown": 10 });

  for (let h = 2; h <= 4; h++) await f.check(list, youtube, hour(h));
  assert.deepEqual(tally(store), { "skipped:before_start": 30 });
  assert.equal(asked, 30);
});

test("an Undo is offered for 7 days, so a retry that releases a video after that cannot bring it back", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  // Video 0 has no listed date; video 1 is listed 20 Sep, before a 1 Nov cutoff.
  const f = savedFollow(store, since("2026-11-01"));
  const list = listing([null, "2026-09-20"]);
  await f.check(list, async () => null, DEC);
  await f.change({ kind: "posted_since", date: "2026-08-01" }, async () => null, hour(1));
  assert.equal(pendingUndo(store, PL, hour(1 + 24 * 7).toISOString())?.queued, 1, "offered up to 7 days on");
  assert.equal(pendingUndo(store, PL, hour(2 + 24 * 7).toISOString()), null, "not offered after 7 days");

  await f.check(list, async () => "2026-09-18", hour(24 * 8));
  assert.equal(state(store, 0), "queued");
  assert.equal(pendingUndo(store, PL, hour(24 * 8).toISOString()), null);
  assert.equal(store.getSyncState(PL).undoBackfill, null, "the retry deletes the expired record");
  assert.equal(undoBackfillChange(store, PL, hour(24 * 8).toISOString()), null);
  assert.equal(state(store, 1), "queued", "the change still stands");
});

test("an Undo no video of its change still waits for is gone, so a later retry cannot offer it again", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  // Video 0 has no listed date; video 1 is listed 20 Sep, before a 1 Nov cutoff.
  const f = savedFollow(store, since("2026-11-01"));
  const list = listing([null, "2026-09-20"]);
  await f.check(list, async () => null, DEC);
  await f.change({ kind: "posted_since", date: "2026-08-01" }, async () => null, hour(1));
  assert.equal(pendingUndo(store, PL, hour(4).toISOString())?.queued, 1);

  store.setStatus(vid(1), "downloading", { now: hour(2).toISOString() });
  assert.equal(pendingUndo(store, PL, hour(4).toISOString()), null);
  await f.check(list, async () => "2026-09-18", hour(3));
  assert.equal(state(store, 0), "queued");
  assert.equal(pendingUndo(store, PL, hour(4).toISOString()), null);
  assert.equal(undoBackfillChange(store, PL, hour(4).toISOString()), null);
});

test("a date retry in flight while the playlist is unfollowed leaves no backoff behind", async () => {
  const db = new Database(":memory:");
  const store = new YoutubeStore(db);
  const f = savedFollow(store, since("2026-09-01"));
  await f.check(listing([null]), async () => null, DEC);

  const slow = gatedLookup(() => null);
  const retry = retryWaitingDates(store, PL, {
    ...f.retryDeps(slow.lookup, hour(1)),
    currentPlaylist: () => f.saved.playlist as YoutubePlaylist | undefined,
  });
  await slow.entered;
  (f.saved as { playlist?: YoutubePlaylist }).playlist = undefined;
  store.deleteSyncState(PL);
  slow.release();
  await retry;
  assert.deepEqual(db.prepare("SELECT video_id FROM youtube_date_lookups").all(), []);
});

const UU = "UUabcdefghijklmnopqrstuv";
const channelListing = (entries: { kind: "video" | "short" | "live"; publishedAt: string | null }[]): FlatListing => ({
  id: UU,
  title: "Uploads",
  channel: "Ada",
  availability: "public",
  playlistCount: entries.length,
  entries: entries.map(({ kind, publishedAt }, i) => ({
    videoId: vid(i),
    title: `Upload ${i}`,
    channel: "Ada",
    durationS: kind === "short" ? 30 : 600,
    publishedAt,
    position: i + 1,
    contentKind: kind,
  })),
});
const channelState = (store: YoutubeStore, n: number) => {
  const v = store.getVideo(vid(n))!;
  return v.skip_kind ? `${v.status}:${v.skip_kind}` : v.status;
};

test("turning Shorts on asks YouTube for at most 20 dates, only those due, and records each miss", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  const off = { shorts: false, live: false };
  const on = { shorts: true, live: false };
  const channel = { ...since("2026-11-01"), id: UU, include: off };
  const list = channelListing(Array.from({ length: 60 }, () => ({ kind: "short" as const, publishedAt: null })));
  await syncPlaylist(store, channel, {
    listPlaylist: async () => list,
    exactUploadDate: async () => null,
    now: () => DEC,
  });

  const asked: string[] = [];
  const none = async (id: string) => {
    asked.push(id);
    return null;
  };
  const deps = { exactUploadDate: none, now: () => hour(1) };
  await changeChannelContent(store, { ...channel, include: on }, on, deps);
  await changeChannelContent(store, { ...channel, include: off }, off, deps);
  await changeChannelContent(store, { ...channel, include: on }, on, deps);
  assert.equal(asked.length, 40);
  assert.equal(new Set(asked).size, 40, "a Short whose date YouTube just missed is not asked again within the hour");
  assert.equal(
    store.awaitingDate(UU, 100, hour(1).toISOString()).length,
    20,
    "the Shorts not asked wait for the retries",
  );
});

test("the Shorts switch counts toward a change's Undo the videos it turns on, from where the replaced filter had them", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  const none = { shorts: false, live: false };
  const all = { shorts: true, live: true };
  // Under Posted since 1 Nov with Shorts on: video 0 is listed 20 Sep, Short 1 has no date, live stream 2 is left out.
  let saved: YoutubePlaylist = { ...since("2026-11-01"), id: UU, include: { shorts: true, live: false } };
  const first = [
    { kind: "video" as const, publishedAt: "2026-09-20" },
    { kind: "short" as const, publishedAt: null },
    { kind: "live" as const, publishedAt: null },
  ];
  const check = (entries: typeof first, lookup: (id: string) => Promise<string | null>, now: Date) =>
    syncPlaylist(store, saved, {
      listPlaylist: async () => channelListing(entries),
      exactUploadDate: lookup,
      now: () => now,
    });
  await check(first, async () => null, DEC);
  assert.deepEqual(
    [0, 1, 2].map((n) => channelState(store, n)),
    ["skipped:before_start", "skipped:date_unknown", "skipped:content"],
  );

  // Posted since 1 Aug releases video 0 and leaves Short 1 waiting for its date.
  await changeBackfill(
    store,
    saved,
    { kind: "posted_since", date: "2026-08-01" },
    { exactUploadDate: async () => null, now: () => hour(1) },
  );
  saved = { ...saved, backfill: { kind: "posted_since", date: "2026-08-01" }, include: none };
  await changeChannelContent(store, saved, none, { exactUploadDate: async () => null, now: () => hour(1) });
  // A new Short 3 comes in while Shorts are off.
  await check([...first, { kind: "short", publishedAt: null }], async () => null, hour(2));

  saved = { ...saved, include: all };
  const dates: Record<string, string | null> = { [vid(1)]: "2026-10-15", [vid(2)]: null };
  await changeChannelContent(store, saved, all, {
    exactUploadDate: async (id) => dates[id] ?? null,
    now: () => hour(2),
  });
  await retryWaitingDates(store, UU, {
    exactUploadDate: async () => "2026-10-10",
    now: () => hour(3),
    currentPlaylist: () => saved,
    changingFilter: () => false,
  });
  assert.deepEqual(
    [0, 1, 2, 3].map((n) => channelState(store, n)),
    ["queued", "queued", "queued", "queued"],
  );
  assert.equal(
    pendingUndo(store, UU, hour(4).toISOString())?.queued,
    3,
    "video 0 from the change, Short 1 that it left waiting, live stream 2 that the switch left waiting",
  );

  assert.deepEqual(undoBackfillChange(store, UU, hour(3).toISOString())?.skipped, 3);
  assert.deepEqual(
    [0, 1, 2, 3].map((n) => channelState(store, n)),
    ["skipped:before_start", "skipped:date_unknown", "skipped:date_unknown", "queued"],
    "Short 3, uploaded after the follow began, is kept by either filter",
  );
});

test("Undo returns a video that waited for its date before the change, and a retry released after it, to waiting", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  // Video 0 has no listed date; video 1 is listed 20 Sep, which Posted since 1 Aug releases.
  const list = listing([null, "2026-09-20"]);
  const f = savedFollow(store, since("2026-11-01"));
  await f.check(list, async () => null, DEC);
  await f.change({ kind: "posted_since", date: "2026-08-01" }, async () => null, hour(1));
  await f.check(list, async () => "2026-10-15", hour(3));
  assert.equal(state(store, 0), "queued");

  undoBackfillChange(store, PL, hour(3).toISOString());
  assert.equal(state(store, 0), "skipped:date_unknown");
});

test("a filter change asks YouTube only for the dates whose retry is due", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  const f = savedFollow(store, since("2026-09-01"));
  const list = listing(Array.from({ length: 30 }, () => null));
  await f.check(list, async () => null, DEC);
  for (let h = 1; h <= 200; h++) await f.check(list, async () => null, hour(h));
  assert.equal(store.awaitingDate(PL, 100, hour(201).toISOString()).length, 0);

  let asked = 0;
  const lookup = async () => {
    asked += 1;
    return null;
  };
  await f.change({ kind: "posted_since", date: "2026-08-01" }, lookup, hour(201));
  await f.change({ kind: "posted_since", date: "2026-09-01" }, lookup, hour(201));
  assert.equal(asked, 0);
  assert.deepEqual(tally(store), { "skipped:date_unknown": 30 });
});

test("a filter change looks up at most 20 dates and leaves the rest waiting for the retries", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  const f = savedFollow(store, since("2026-09-01"));
  const list = listing(Array.from({ length: 50 }, () => null));
  await f.check(list, async () => null, DEC);

  const asked: string[] = [];
  await f.change(
    { kind: "posted_since", date: "2026-08-01" },
    async (id) => {
      asked.push(id);
      return null;
    },
    hour(1),
  );
  assert.equal(asked.length, 20);
  assert.deepEqual(tally(store), { "skipped:date_unknown": 50 });
  const due = store.awaitingDate(PL, 100, hour(1).toISOString()).map((v) => v.video_id);
  assert.equal(due.length, 30, "each miss of the change waits for its retry like a retry's miss");
  assert.ok(asked.every((id) => !due.includes(id)));
});

test("unfollowing forgets the playlist's date backoff, so a new follow's retries ask at once", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  const f = savedFollow(store, since("2026-09-01"));
  const list = listing([null, null]);
  await f.check(list, async () => null, DEC);
  for (let h = 1; h <= 200; h++) await f.check(list, async () => null, hour(h));

  store.deleteSyncState(PL);
  await f.check(list, async () => null, hour(201));
  let asked = 0;
  await f.check(
    list,
    async () => {
      asked += 1;
      return "2026-11-01";
    },
    hour(202),
  );
  assert.equal(asked, 2);
  assert.deepEqual(tally(store), { queued: 2 });
});

test("a filter change spends its lookups on the videos waiting to download first", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  const f = savedFollow(store, since("2026-09-01"));
  // 25 undated videos, then video 25, listed 5 Nov and queued without a lookup.
  const list = listing([...Array.from({ length: 25 }, () => null), "2026-11-05"]);
  await f.check(list, async () => null, DEC);
  assert.equal(state(store, 25), "queued");

  await f.change(
    { kind: "posted_since", date: "2026-11-01" },
    async (id) => (id === vid(25) ? "2026-10-30" : null),
    hour(1),
  );
  assert.equal(state(store, 25), "skipped:before_start");
});

test("Undo puts back every video the change moved, the ones it skipped or left waiting included", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  // Posted since 1 Nov. Videos 0 and 1 have no listed date and YouTube answers nothing at first; 2 and 3 are kept.
  const f = savedFollow(store, since("2026-11-01"));
  const list = listing([null, null, "2026-11-20", "2026-12-01"]);
  await f.check(list, async () => null, DEC);
  const before = [0, 1, 2, 3].map((n) => state(store, n));
  assert.deepEqual(before, ["skipped:date_unknown", "skipped:date_unknown", "queued", "queued"]);

  // Posted since 1 Dec, as YouTube dates video 0 10 Nov and video 1 5 Dec, but not video 3.
  const dates = exactFrom(["2026-11-10", "2026-12-05", null, null]);
  await f.change({ kind: "posted_since", date: "2026-12-01" }, dates, hour(1));
  assert.deepEqual(
    [0, 1, 2, 3].map((n) => state(store, n)),
    ["skipped:before_start", "queued", "skipped:before_start", "skipped:date_unknown"],
  );
  assert.deepEqual(pendingUndo(store, PL, hour(4).toISOString()), {
    from: { kind: "posted_since", date: "2026-11-01" },
    at: hour(1).toISOString(),
    released: 1,
    queued: 1,
  });

  assert.deepEqual(undoBackfillChange(store, PL, hour(1).toISOString()), {
    from: { kind: "posted_since", date: "2026-11-01" },
    skipped: 1,
  });
  assert.deepEqual(
    [0, 1, 2, 3].map((n) => state(store, n)),
    before,
  );
  f.saved.playlist = { ...f.saved.playlist, backfill: { kind: "posted_since", date: "2026-11-01" } };
  for (let h = 2; h <= 6; h++) await f.check(list, exactFrom(["2026-11-10", "2026-12-05", null, null]), hour(h));
  assert.deepEqual(tally(store), { queued: 4 }, "the retries keep every video under Posted since 1 Nov");
});

test("Shorts turned on while a change's Undo stands go back where the replaced filter has them", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  const on = { shorts: true, live: false };
  // Posted since 1 Dec with Shorts off: video 0 and Short 1 are both listed 20 Nov.
  let saved: YoutubePlaylist = { ...since("2026-12-01"), id: UU };
  const entries = [
    { kind: "video" as const, publishedAt: "2026-11-20" },
    { kind: "short" as const, publishedAt: "2026-11-20" },
  ];
  await syncPlaylist(store, saved, {
    listPlaylist: async () => channelListing(entries),
    exactUploadDate: async () => null,
    now: () => DEC,
  });
  assert.deepEqual(
    [0, 1].map((n) => channelState(store, n)),
    ["skipped:before_start", "skipped:content"],
  );

  const widened = { kind: "posted_since" as const, date: "2026-11-01" };
  await changeBackfill(store, saved, widened, { exactUploadDate: async () => null, now: () => hour(1) });
  saved = { ...saved, backfill: widened, include: on };
  await changeChannelContent(store, saved, on, { exactUploadDate: async () => null, now: () => hour(2) });
  assert.deepEqual(
    [0, 1].map((n) => channelState(store, n)),
    ["queued", "queued"],
  );
  assert.equal(pendingUndo(store, UU, hour(4).toISOString())?.queued, 2);

  assert.deepEqual(undoBackfillChange(store, UU, hour(3).toISOString())?.skipped, 2);
  assert.deepEqual(
    [0, 1].map((n) => channelState(store, n)),
    ["skipped:before_start", "skipped:before_start"],
  );
});

test("an Undo saved by 1.0.0 still undoes as it did then", async () => {
  const store = new YoutubeStore(new Database(":memory:"));
  const f = savedFollow(store, follow({ kind: "all" }));
  await f.check(listing(["2026-09-20", null, null, "2026-11-20"]), async () => null, DEC);
  store.setStatus(vid(2), "skipped", { skipKind: "date_unknown", now: hour(1).toISOString() });
  const from = { kind: "posted_since" as const, date: "2026-11-01" };
  // 1.0.0 released videos 0 and 1, 1 having waited for its date, and left video 2 waiting where it had been before the start.
  const saved = {
    from,
    at: hour(1).toISOString(),
    videoIds: [vid(0), vid(1)],
    dateUnknownIds: [vid(1)],
    beforeStartIds: [vid(2)],
  };
  store.updateSyncState(PL, { undoBackfill: saved as unknown as PlaylistSyncState["undoBackfill"] });

  assert.deepEqual(pendingUndo(store, PL, hour(4).toISOString()), {
    from,
    at: hour(1).toISOString(),
    released: 2,
    queued: 2,
  });
  assert.deepEqual(undoBackfillChange(store, PL, hour(2).toISOString()), { from, skipped: 2 });
  assert.deepEqual(
    [0, 1, 2, 3].map((n) => state(store, n)),
    ["skipped:before_start", "skipped:date_unknown", "skipped:before_start", "queued"],
  );
});
