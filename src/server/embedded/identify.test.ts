import assert from "node:assert/strict";
import { test } from "node:test";
import { type KindEvidence, languageOfText, namedLanguage, trackKind } from "./identify.js";

const named: [tag: string | null, title: string | null, language: string | null][] = [
  ["eng", null, "en"],
  ["en", null, "en"],
  ["en-US", null, "en"],
  ["jpn", "Dialogue", "ja"],
  ["ger", null, "de"],
  ["deu", null, "de"],
  ["fre", "SDH", "fr"],
  // Chinese is never taken for Traditional without a word that says so.
  ["chi", null, "zh"],
  ["zho", null, "zh"],
  ["zh", "Chinese", "zh"],
  ["chi", "简繁", "zh"],
  ["chi", "繁體中文", "zh-Hant"],
  ["chi", "繁中", "zh-Hant"],
  ["chi", "Traditional", "zh-Hant"],
  ["zho", "简体中文", "zh-Hans"],
  ["zho", "简中", "zh-Hans"],
  ["chi", "Simplified Chinese", "zh-Hans"],
  ["zh-TW", null, "zh-Hant"],
  ["zh-Hant", null, "zh-Hant"],
  ["zh-CN", null, "zh-Hans"],
  ["cht", null, "zh-Hant"],
  ["chs", null, "zh-Hans"],
  [null, "繁體中文", "zh-Hant"],
  [null, "CHS", "zh-Hans"],
  [null, "Japanese", "ja"],
  [null, "Deutsch (Forced)", "de"],
  // FFprobe reports "eng" for a Matroska track without a tag, so the title may correct it.
  ["eng", "Japanese", "ja"],
  ["jpn", "English signs", "ja"],
  [null, "HI", null],
  [null, "Full", null],
  [null, null, null],
];

test("a track's language comes from its tag and its title, and unclear Chinese stays unclear", () => {
  for (const [tag, title, language] of named) assert.equal(namedLanguage(tag, title), language, `${tag} / ${title}`);
});

const plain: KindEvidence = {
  title: null,
  forced: false,
  hearingImpaired: false,
  commentary: false,
  lyrics: false,
  cues: null,
  durationSeconds: null,
};

test("a track's kind comes from its flags, its title and how many lines it has for the film's length", () => {
  const kinds: [Partial<KindEvidence>, string][] = [
    [{}, "full"],
    [{ title: "English" }, "full"],
    [{ title: "Full dialogue, signs and songs" }, "full"],
    [{ title: "Director's commentary" }, "commentary"],
    [{ commentary: true }, "commentary"],
    [{ title: "Forced commentary", forced: true }, "commentary"],
    [{ forced: true }, "forced"],
    [{ title: "English (Forced)" }, "forced"],
    [{ title: "Signs & Songs" }, "signs"],
    [{ lyrics: true }, "signs"],
    [{ hearingImpaired: true }, "sdh"],
    [{ title: "English SDH" }, "sdh"],
    [{ title: "English [CC]" }, "sdh"],
    // 12 lines in a two-hour film are its foreign parts; a short clip proves nothing.
    [{ cues: 12, durationSeconds: 7200 }, "signs"],
    [{ cues: 1400, durationSeconds: 7200 }, "full"],
    [{ cues: 2, durationSeconds: 300 }, "full"],
  ];
  for (const [evidence, kind] of kinds)
    assert.equal(trackKind({ ...plain, ...evidence }), kind, JSON.stringify(evidence));
});

test("the text settles what the tag left open, and guesses nothing from little text", () => {
  assert.equal(languageOfText("我們說這個體會很難，對嗎？", "zh"), "zh-Hant");
  assert.equal(languageOfText("我们说这个体会很难，对吗？", "zh"), "zh-Hans");
  assert.equal(languageOfText("你好", "zh"), "zh");
  assert.equal(languageOfText("Hello there", null), null);
  const english = "I never told you what happened that night. We were standing by the river when the lights went out. ";
  assert.equal(languageOfText(english.repeat(4), null), "en");
  const japanese = "昨日の夜、何があったのか、まだ話していなかったね。川のそばに立っていたら、急に明かりが消えたんだ。";
  assert.equal(languageOfText(japanese.repeat(6), null), "ja");
});
