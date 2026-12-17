import test from "node:test";
import assert from "node:assert/strict";
import { needsExactDate } from "../../shared/posted-dates.js";
import { selectBackfill, type BackfillEntry } from "./backfill.js";

const TODAY = "2026-09-30";

// Rounded dates as a flat listing reports them, newest first.
const ENTRIES: BackfillEntry[] = [
  { videoId: "uXspbC2srEQ", publishedAt: "2026-09-30" },
  { videoId: "BHPDsGVciDk", publishedAt: "2026-09-26" },
  { videoId: "HiT2MyR-ZYk", publishedAt: "2026-08-30" },
  { videoId: "72Im-Mm5JKs", publishedAt: "2026-07-30" },
  { videoId: "qN6OM1IzjIE", publishedAt: "2025-09-30" },
];

const noLookups = async () => {
  throw new Error("no exact lookup expected");
};

test("All keeps every entry and None keeps nothing", async () => {
  const all = await selectBackfill({ kind: "all" }, ENTRIES, {
    exactUploadDate: noLookups,
    today: TODAY,
  });
  assert.deepEqual([...all.selected], ["uXspbC2srEQ", "BHPDsGVciDk", "HiT2MyR-ZYk", "72Im-Mm5JKs", "qN6OM1IzjIE"]);
  const none = await selectBackfill({ kind: "none" }, ENTRIES, {
    exactUploadDate: noLookups,
    today: TODAY,
  });
  assert.deepEqual([...none.selected], []);
});

test("Posted since looks up exact dates only for entries inside the rounding window", async () => {
  const looked: string[] = [];
  const exact: Record<string, string> = { "HiT2MyR-ZYk": "2026-08-12", "72Im-Mm5JKs": "2026-07-28" };
  const result = await selectBackfill({ kind: "posted_since", date: "2026-08-01" }, ENTRIES, {
    exactUploadDate: async (id) => {
      looked.push(id);
      return exact[id] ?? null;
    },
    today: TODAY,
  });

  assert.deepEqual(looked, ["HiT2MyR-ZYk"]);
  assert.deepEqual([...result.selected], ["uXspbC2srEQ", "BHPDsGVciDk", "HiT2MyR-ZYk"]);
  assert.deepEqual([...result.exactDates], [["HiT2MyR-ZYk", "2026-08-12"]]);
});

test("Posted since skips a video near the cutoff whose exact date cannot be found", async () => {
  const result = await selectBackfill(
    { kind: "posted_since", date: "2026-08-01" },
    [{ videoId: "HiT2MyR-ZYk", publishedAt: "2026-08-30" }],
    {
      exactUploadDate: async () => null,
      today: TODAY,
    },
  );
  assert.deepEqual([...result.selected], []);
});

test("Posted since looks up a date yt-dlp rounded up to the next day", async () => {
  // yt-dlp rounds "now - N" to the nearest day: at 2026-12-28T14:00Z "3 weeks ago" lists as 2026-12-08,
  // for a video posted 2026-11-30.
  const looked: string[] = [];
  const { selected } = await selectBackfill(
    { kind: "posted_since", date: "2026-12-01" },
    [{ videoId: "HiT2MyR-ZYk", publishedAt: "2026-12-08" }],
    {
      exactUploadDate: async (id) => {
        looked.push(id);
        return "2026-11-30";
      },
      today: "2026-12-28",
    },
  );
  assert.deepEqual({ looked, selected: [...selected] }, { looked: ["HiT2MyR-ZYk"], selected: [] });
});

test("needsExactDate checks rounded dates within one rounding step and a day either side of the cutoff", () => {
  assert.equal(needsExactDate("2026-08-30", "2026-08-01", TODAY), true);
  assert.equal(needsExactDate("2026-09-15", "2026-09-10", TODAY), true);
  // At 2026-12-03T14:00Z "2 days ago" lists as 2026-12-02 for a video posted 2026-11-30T20:00Z.
  assert.equal(needsExactDate("2026-12-02", "2026-12-01", "2026-12-03"), true);
  assert.equal(needsExactDate("2026-09-26", "2026-09-25", TODAY), true);
  assert.equal(needsExactDate("2026-09-27", "2026-09-25", TODAY), false);
  assert.equal(needsExactDate("2026-07-30", "2026-08-01", TODAY), false);
  assert.equal(needsExactDate("2025-09-30", "2025-01-01", TODAY), true);
  assert.equal(needsExactDate(null, "2026-01-01", TODAY), true);
});

test("in March, a video YouTube shows as '1 month ago' gets its exact date looked up near a 1 Feb cutoff", async () => {
  // yt-dlp dates '1 month ago' on 2027-03-10 as 2027-02-10, the same day as '4 weeks ago'; the video went up 20 Jan.
  const today = "2027-03-10";
  assert.equal(needsExactDate("2027-02-10", "2027-02-01", today), true);
  const looked: string[] = [];
  const { selected } = await selectBackfill(
    { kind: "posted_since", date: "2027-02-01" },
    [{ videoId: "HiT2MyR-ZYk", publishedAt: "2027-02-10" }],
    {
      exactUploadDate: async (id) => {
        looked.push(id);
        return "2027-01-20";
      },
      today,
    },
  );
  assert.deepEqual({ looked, selected: [...selected] }, { looked: ["HiT2MyR-ZYk"], selected: [] });
});

test("Posted since leaves a video undecided, neither kept nor left out, when its exact date cannot be found", async () => {
  const selection = await selectBackfill(
    { kind: "posted_since", date: "2026-09-01" },
    [
      { videoId: "uXspbC2srEQ", publishedAt: "2026-09-30" },
      { videoId: "HiT2MyR-ZYk", publishedAt: "2026-09-05" },
      { videoId: "72Im-Mm5JKs", publishedAt: null },
      { videoId: "qN6OM1IzjIE", publishedAt: "2025-09-30" },
    ],
    { exactUploadDate: async () => null, today: TODAY },
  );
  assert.deepEqual(
    { selected: [...selection.selected], undecided: [...selection.undecided] },
    { selected: ["uXspbC2srEQ"], undecided: ["HiT2MyR-ZYk", "72Im-Mm5JKs"] },
  );
});
