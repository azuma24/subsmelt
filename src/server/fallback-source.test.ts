import assert from "node:assert/strict";
import { test } from "node:test";
import { bestFallbackSource, type FallbackCandidate } from "./fallback-source.js";

type Named = FallbackCandidate & { name: string };

const sidecar = (name: string, language: string | null, cues: number, extra: Partial<FallbackCandidate> = {}) => ({
  name,
  origin: "sidecar" as const,
  resolvedLanguage: language,
  forced: false,
  bitmap: false,
  hearingImpaired: false,
  cues,
  preference: 0,
  ...extra,
});
const embedded = (name: string, language: string | null, cues: number, extra: Partial<FallbackCandidate> = {}) => ({
  ...sidecar(name, language, cues, extra),
  origin: "embedded" as const,
});

const cases: { title: string; targets: string[]; candidates: Named[]; pick: string | undefined }[] = [
  {
    title: "plain before SDH, whatever the cue count",
    targets: ["zh-Hant"],
    candidates: [
      sidecar("Movie.es.sdh.srt", "es", 1500, { hearingImpaired: true }),
      sidecar("Movie.ja.srt", "ja", 900),
    ],
    pick: "Movie.ja.srt",
  },
  {
    title: "languages are not ranked: the most cues wins",
    targets: ["zh-Hant"],
    candidates: [sidecar("Movie.ja.srt", "ja", 700), sidecar("Movie.ko.srt", "ko", 1100)],
    pick: "Movie.ko.srt",
  },
  {
    title: "Simplified Chinese is a source for a Traditional task",
    targets: ["zh-Hant"],
    candidates: [sidecar("Movie.ja.srt", "ja", 800), sidecar("Movie.zh-CN.srt", "zh-Hans", 1200)],
    pick: "Movie.zh-CN.srt",
  },
  {
    title: "a subtitle already in the only target language is skipped",
    targets: ["zh-Hant"],
    candidates: [sidecar("Movie.zh-TW.srt", "zh-Hant", 1500), sidecar("Movie.ja.srt", "ja", 800)],
    pick: "Movie.ja.srt",
  },
  {
    title: "a subtitle in one of several target languages still feeds the others",
    targets: ["en", "zh-Hant"],
    candidates: [sidecar("Movie.eng.srt", "en", 1500), sidecar("Movie.ja.srt", "ja", 800)],
    pick: "Movie.eng.srt",
  },
  {
    title: "forced-only gives nothing",
    targets: ["en"],
    candidates: [
      sidecar("Movie.ja.forced.srt", "ja", 40, { forced: true }),
      embedded("track 2", "fr", 30, { forced: true }),
    ],
    pick: undefined,
  },
  {
    title: "picture-only gives nothing",
    targets: ["en"],
    candidates: [
      embedded("PGS track", "ja", 1200, { bitmap: true }),
      embedded("VobSub track", "fr", 900, { bitmap: true }),
    ],
    pick: undefined,
  },
  {
    title: "a separate file before an embedded track with more cues",
    targets: ["en"],
    candidates: [embedded("track 3", "ja", 2000), sidecar("Movie.fr.srt", "fr", 600)],
    pick: "Movie.fr.srt",
  },
  {
    title: "a labelled file before an unlabelled one with more cues",
    targets: ["en"],
    candidates: [sidecar("Movie.srt", null, 2000), sidecar("Movie.de.srt", "de", 600)],
    pick: "Movie.de.srt",
  },
  {
    title: "an unlabelled file is used when it is the only one",
    targets: ["en"],
    candidates: [sidecar("Movie.srt", null, 600), sidecar("Movie.ja.forced.srt", "ja", 40, { forced: true })],
    pick: "Movie.srt",
  },
  {
    title: "a text track is used past a picture track and an SDH file outranks any track",
    targets: ["en"],
    candidates: [
      embedded("PGS track", "ja", 1200, { bitmap: true }),
      embedded("track 4", "ko", 900),
      sidecar("Movie.es.sdh.srt", "es", 300, { hearingImpaired: true }),
    ],
    pick: "Movie.es.sdh.srt",
  },
  {
    title: "between embedded tracks: plain before SDH, then the most cues",
    targets: ["en"],
    candidates: [
      embedded("track 2", "fr", 1500, { hearingImpaired: true }),
      embedded("track 3", "ja", 700),
      embedded("track 4", "ko", 900),
    ],
    pick: "track 4",
  },
  { title: "no candidates gives nothing", targets: ["en"], candidates: [], pick: undefined },
];

for (const { title, targets, candidates, pick } of cases) {
  test(`fallback source: ${title}`, () => {
    assert.equal(bestFallbackSource(candidates, targets)?.name, pick);
  });
}
