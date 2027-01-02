import assert from "node:assert/strict";
import { test } from "node:test";
import type { EmbeddedSubtitleTrack } from "../../shared/embedded-subtitles.js";
import { bestTrack, chooseTracks } from "./choose.js";

let next = 0;
const track = (language: string | null, extra: Partial<EmbeddedSubtitleTrack> = {}): EmbeddedSubtitleTrack => ({
  index: next++,
  codec: "subrip",
  language,
  resolvedLanguage: language,
  title: null,
  isDefault: false,
  isForced: false,
  isHearingImpaired: false,
  isBitmap: false,
  cues: 1000,
  format: "srt",
  kind: "full",
  ...extra,
});
const picture = { codec: "hdmv_pgs_subtitle", isBitmap: true, format: null };

test("the best track is complete, then plain, then the default one, then the longest", () => {
  const full = track("en");
  const sdh = track("en", { kind: "sdh", isDefault: true, cues: 1300 });
  const partial = track("en", { isDefault: true, cues: 90 });
  const asDefault = track("en", { isDefault: true, cues: 950 });
  assert.equal(bestTrack([sdh, full]), full);
  assert.equal(bestTrack([partial, sdh]), sdh, "SDH when nothing plain is complete");
  assert.equal(bestTrack([partial, full]), full);
  assert.equal(bestTrack([full, asDefault]), asDefault);
  assert.equal(bestTrack([track("en", { cues: null }), track("en", { cues: null })])?.cues, null);
});

test("forced, signs, commentary and image tracks are never chosen", () => {
  const only = [
    track("en", { kind: "forced" }),
    track("en", { kind: "signs" }),
    track("en", { kind: "commentary", isDefault: true }),
    track("en", picture),
  ];
  assert.equal(bestTrack(only), undefined);
});

const wanted = {
  targets: ["zh-Hant"],
  languages: [] as string[],
  source: true,
  preference: [] as string[],
  preferred: "zh-TW" as const,
};

test("a track in the target language is taken and no source is picked beside it", () => {
  const english = track("en");
  const chinese = track("zh-Hant");
  const chosen = chooseTracks([english, chinese], wanted);
  assert.deepEqual(chosen.tracks, [chinese]);
  assert.equal(chosen.source, null);
});

test("Chinese of an unknown script neither satisfies the target nor becomes its source", () => {
  const unclear = track("zh");
  const english = track("en", { cues: 10 });
  const chosen = chooseTracks([unclear, english], wanted);
  assert.deepEqual(chosen.targets, []);
  assert.equal(chosen.source, english);
});

test("Simplified can be the source for Traditional", () => {
  const simplified = track("zh-Hans");
  assert.equal(chooseTracks([simplified], wanted).source, simplified);
});

test("the listed languages decide which source is used, and each is extracted once", () => {
  const japanese = track("ja", { cues: 400 });
  const english = track("en", { cues: 1200 });
  const tracks = [japanese, english];
  assert.equal(chooseTracks(tracks, wanted).source, english, "without a list, the one with most lines");
  const listed = chooseTracks(tracks, { ...wanted, languages: ["ja"], preference: ["ja"] });
  assert.equal(listed.source, japanese);
  assert.deepEqual(listed.tracks, [japanese]);
});
