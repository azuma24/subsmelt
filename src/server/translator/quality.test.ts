import assert from "node:assert/strict";
import test from "node:test";
import { QUALITY_KINDS, type QualityKind } from "../../shared/quality.js";
import { native } from "../native.js";
import { assessCues, checkCues, fixCues, type TimedCue } from "./quality.js";
import { limitsFor, measureText, measureTexts } from "./quality-profile.js";
import { rewrapLongLines } from "./quality-wrap.js";

const cue = (start: number, end: number, text: string): TimedCue => ({ start, end, text });
const kindsOf = (cues: TimedCue[], language = "en") => checkCues(cues, language).map((flag) => flag.kind);
const chars = (count: number, char = "a") => char.repeat(count);
const ALL_KINDS = [...QUALITY_KINDS];

test("cps is flagged only above the reading speed, rounded to one decimal", () => {
  assert.deepEqual(checkCues([cue(0, 1000, chars(20))], "en"), []);
  assert.deepEqual(checkCues([cue(0, 1000, chars(21))], "en"), [{ index: 1, kind: "cps", value: 21, limit: 20 }]);
  assert.deepEqual(checkCues([cue(0, 3000, `${chars(30)}\n${chars(31)}`)], "en"), [
    { index: 1, kind: "cps", value: 20.3, limit: 20 },
  ]);
});

test("cps counts the text a reader sees, not markup or line breaks", () => {
  const styled = `<i>{\\an8}${chars(10)}</i>\n<b>${chars(10)}</b>`;
  assert.deepEqual(checkCues([cue(0, 1000, styled)], "en"), []);
});

test("a character reference counts as the one character a player shows", () => {
  const line = `${chars(38)} &amp; &#233;`;
  assert.deepEqual(checkCues([cue(0, 6000, line)], "en"), []);
  assert.deepEqual(checkCues([cue(0, 6000, `${line}a`)], "en"), [
    { index: 1, kind: "long_line", value: 43, limit: 42 },
  ]);
});

test("an overlap is flagged when a cue ends after the next one starts", () => {
  assert.deepEqual(checkCues([cue(0, 2000, "One"), cue(2000, 4000, "Two")], "en"), []);
  assert.deepEqual(checkCues([cue(0, 2500, "One"), cue(2000, 4000, "Two")], "en"), [
    { index: 1, kind: "overlap", value: 500, limit: 0 },
  ]);
});

test("in a file out of time order, an overlap is measured against the next cue in time", () => {
  const outOfOrder = [cue(0, 500, "Hello"), cue(5000, 6000, "Later"), cue(600, 1500, "Sign")];
  assert.deepEqual(
    checkCues(outOfOrder, "en").map((flag) => [flag.index, flag.kind]),
    [[1, "short"]],
  );
  const hidden = [cue(0, 2000, "First"), cue(5000, 6000, "Later"), cue(1500, 3000, "Between")];
  assert.deepEqual(checkCues(hidden, "en"), [{ index: 1, kind: "overlap", value: 500, limit: 0 }]);
  assert.deepEqual(fixCues(hidden, ["overlap"], "en")[0], cue(0, 1500, "First"));
});

test("in a file out of time order, a fix extends a cue only up to the next cue in time", () => {
  const outOfOrder = [cue(0, 500, "Hello"), cue(5000, 6000, "Later"), cue(600, 1500, "Sign")];
  assert.deepEqual(fixCues(outOfOrder, ["short", "overlap"], "en"), [
    cue(0, 600, "Hello"),
    cue(5000, 6000, "Later"),
    cue(600, 1500, "Sign"),
  ]);
});

test("a cue shorter than the minimum duration is flagged", () => {
  assert.deepEqual(checkCues([cue(1000, 1833, "Hi")], "en"), []);
  assert.deepEqual(checkCues([cue(1000, 1832, "Hi")], "en"), [{ index: 1, kind: "short", value: 832, limit: 833 }]);
});

test("one long_line flag per cue reports its widest line", () => {
  assert.deepEqual(checkCues([cue(0, 7000, chars(42))], "en"), []);
  assert.deepEqual(checkCues([cue(0, 7000, `${chars(45)}\n${chars(50)}`)], "en"), [
    { index: 1, kind: "long_line", value: 50, limit: 42 },
  ]);
});

test("a cue's flags come in QUALITY_KINDS order, and cues in file order", () => {
  const flags = checkCues([cue(0, 2000, "Fine"), cue(3000, 3500, chars(50)), cue(3400, 5000, "Next")], "en");
  assert.deepEqual(
    flags.map((flag) => [flag.index, flag.kind]),
    [
      [2, "cps"],
      [2, "overlap"],
      [2, "long_line"],
      [2, "short"],
    ],
  );
});

test("the same cue meets the Latin limits and breaks the Japanese ones", () => {
  const line = "これはとても長い日本語の文章です";
  assert.deepEqual(kindsOf([cue(0, 6000, line)], "en"), []);
  assert.deepEqual(checkCues([cue(0, 6000, line)], "ja"), [{ index: 1, kind: "long_line", value: 16, limit: 13 }]);
  assert.deepEqual(kindsOf([cue(0, 1000, "これはペン")], "ja"), ["cps"]);
  assert.deepEqual(kindsOf([cue(0, 600, "はい")], "ja"), []);
  assert.deepEqual(kindsOf([cue(0, 600, "Yes")], "en"), ["short"]);
});

test("CJK profiles count a half-width character as half", () => {
  const fits = `你好${chars(28)}`;
  assert.deepEqual(checkCues([cue(0, 7000, fits)], "zh-Hant"), []);
  assert.deepEqual(checkCues([cue(0, 7000, `${fits}xx`)], "zh-Hans"), [
    { index: 1, kind: "long_line", value: 17, limit: 16 },
  ]);
  assert.deepEqual(checkCues([cue(0, 7000, "안녕하세요 반갑습니다 오늘은 OK!!")], "ko"), [
    { index: 1, kind: "long_line", value: 16.5, limit: 16 },
  ]);
});

test("a language outside the CJK profiles uses the Latin limits", () => {
  for (const language of ["en", "fr", "pt-BR", ""]) {
    assert.deepEqual(checkCues([cue(0, 7000, chars(43))], language)[0]?.limit, 42, language);
  }
  assert.deepEqual(checkCues([cue(0, 7000, chars(17, "中"))], "zh")[0]?.limit, 16);
});

test("Russian, Hebrew, Vietnamese and Thai read at 17 characters per second, and Hindi at 22", () => {
  for (const language of ["ru", "he", "heb", "vi", "th"]) {
    assert.deepEqual(checkCues([cue(0, 1000, chars(17))], language), [], language);
    assert.deepEqual(checkCues([cue(0, 1000, chars(18))], language), [{ index: 1, kind: "cps", value: 18, limit: 17 }]);
  }
  assert.deepEqual(checkCues([cue(0, 1000, chars(22))], "hi"), []);
  assert.deepEqual(checkCues([cue(0, 1000, chars(23))], "hi"), [{ index: 1, kind: "cps", value: 23, limit: 22 }]);
  assert.deepEqual(checkCues([cue(0, 7000, chars(43))], "ru")[0], {
    index: 1,
    kind: "long_line",
    value: 43,
    limit: 42,
  });
});

test("a Thai line holds 35 characters, its tone marks and upper and lower vowels not counted", () => {
  const syllable = "กี่"; // a consonant with an upper vowel and a tone mark: one counted character
  assert.deepEqual(checkCues([cue(0, 7000, syllable.repeat(35))], "th"), []);
  assert.deepEqual(checkCues([cue(0, 7000, syllable.repeat(36))], "th"), [
    { index: 1, kind: "long_line", value: 36, limit: 35 },
  ]);
});

test("Cantonese takes the Chinese limits", () => {
  assert.deepEqual(checkCues([cue(0, 7000, chars(17, "粵"))], "yue"), [
    { index: 1, kind: "long_line", value: 17, limit: 16 },
  ]);
});

test("a blank cue gets no text flags but still bounds the cue before it", () => {
  const cues = [cue(0, 1500, "Hello"), cue(1000, 1100, "<i></i>"), cue(1100, 1150, "&nbsp;")];
  assert.deepEqual(
    checkCues(cues, "en").map((flag) => [flag.index, flag.kind]),
    [[1, "overlap"]],
  );
  const fixed = fixCues(cues, ALL_KINDS, "en");
  assert.equal(fixed[0].end, 1000);
  assert.deepEqual(fixed.slice(1), cues.slice(1));
});

test("an overlap fix ends the cue where the next starts, unless the next starts no later", () => {
  const fixed = fixCues([cue(0, 2500, "One"), cue(2000, 4000, "Two")], ["overlap"], "en");
  assert.deepEqual(fixed, [cue(0, 2000, "One"), cue(2000, 4000, "Two")]);

  const sameStart = [cue(1000, 3000, "One"), cue(1000, 2000, "Two")];
  assert.deepEqual(fixCues(sameStart, ["overlap"], "en"), sameStart);
  assert.deepEqual(kindsOf(sameStart), ["overlap"]);
});

test("a short cue extends into the free time before the next cue", () => {
  assert.deepEqual(fixCues([cue(0, 400, "Hi"), cue(2000, 3000, "There")], ["short"], "en")[0], cue(0, 833, "Hi"));
  assert.deepEqual(fixCues([cue(0, 400, "Hi"), cue(600, 3000, "There")], ["short"], "en")[0], cue(0, 600, "Hi"));
  assert.deepEqual(fixCues([cue(9000, 9100, "Bye")], ["short"], "en"), [cue(9000, 9833, "Bye")]);
  assert.deepEqual(fixCues([cue(0, 300, "はい")], ["short"], "ja"), [cue(0, 500, "はい")]);
});

test("a fast cue extends to the time its text needs, at most seven seconds", () => {
  assert.deepEqual(fixCues([cue(0, 1000, chars(30))], ["cps"], "en"), [cue(0, 1500, chars(30))]);
  assert.deepEqual(fixCues([cue(0, 1000, "これはペンです")], ["cps"], "ja"), [cue(0, 1750, "これはペンです")]);
  const long = `${chars(40)}\n${chars(40)}\n${chars(40)}\n${chars(40)}`;
  assert.deepEqual(fixCues([cue(0, 1000, long)], ["cps"], "en"), [cue(0, 7000, long)]);
});

test("short and cps together take the longer target, and neither shortens a cue", () => {
  assert.deepEqual(fixCues([cue(0, 100, chars(10))], ["short", "cps"], "en"), [cue(0, 833, chars(10))]);
  assert.deepEqual(fixCues([cue(0, 100, chars(30))], ["short", "cps"], "en"), [cue(0, 1500, chars(30))]);
  const slow = [cue(0, 9000, "Long enough")];
  assert.deepEqual(fixCues(slow, ALL_KINDS, "en"), slow);
});

test("only the selected kinds are fixed", () => {
  const cues = [cue(0, 300, "Hi"), cue(200, 4000, chars(50))];
  assert.deepEqual(fixCues(cues, ["overlap"], "en"), [cue(0, 200, "Hi"), cues[1]]);
  assert.deepEqual(fixCues(cues, ["long_line"], "en")[0], cues[0]);
});

test("a long line breaks in two at the most balanced space, the shorter line on top on a tie", () => {
  const word = (char: string) => chars(20, char);
  const [fixed] = fixCues([cue(0, 7000, `${word("a")} ${word("b")} ${word("c")}`)], ["long_line"], "en");
  assert.equal(fixed.text, `${word("a")}\n${word("b")} ${word("c")}`);
});

test("a long line prefers a break right after punctuation when both lines fit", () => {
  const [fixed] = fixCues([cue(0, 7000, "Well, I think we should leave before the storm")], ["long_line"], "en");
  assert.equal(fixed.text, "Well,\nI think we should leave before the storm");
});

test("a cue that fits in no two-line split keeps its text exactly and stays flagged", () => {
  const text = `${chars(30, "a")} ${chars(30, "b")}  ${chars(30, "c")}`;
  const fixed = fixCues([cue(0, 7000, text)], ["long_line"], "en");
  assert.equal(fixed[0].text, text);
  assert.deepEqual(kindsOf(fixed), ["long_line"]);

  const chinese = "我們今天晚上要一起去看那部大家都說非常好看的新電影，看完再去夜市吃點東西。";
  const [kept] = fixCues([cue(0, 7000, chinese)], ["long_line"], "zh-Hant");
  assert.equal(kept.text, chinese, "37 characters fit in no two lines of 16");
});

test("a three-line cue with a long line joins into two lines when they fit, and never into more", () => {
  const [fixed] = fixCues(
    [cue(0, 7000, "We will leave\ntomorrow morning before the rain falls on the\ntown.")],
    ["long_line"],
    "en",
  );
  assert.equal(fixed.text, "We will leave tomorrow morning\nbefore the rain falls on the town.");
  const crowded = `${chars(41)}\n${chars(41)}\n${chars(43)}`;
  assert.equal(fixCues([cue(0, 7000, crowded)], ["long_line"], "en")[0].text, crowded);
});

test("a block with a word wider than a row is left as it is and stays flagged", () => {
  const text = `Open https://example.com/${chars(40)} now`;
  const fixed = fixCues([cue(0, 7000, text)], ["long_line"], "en");
  assert.equal(fixed[0].text, text);
  assert.deepEqual(kindsOf(fixed), ["long_line"]);
});

test("a cue with two speakers keeps one line each, so a long one stays as it is", () => {
  const text = "- Are you coming with us tonight to the party?\n- No.";
  const fixed = fixCues([cue(0, 7000, text)], ["long_line"], "en");
  assert.equal(fixed[0].text, text);
  assert.deepEqual(kindsOf(fixed), ["long_line"]);
});

test("a single speaker's long line breaks with the dash kept on its words", () => {
  const [fixed] = fixCues([cue(0, 7000, "- Are you coming with us tonight to the party?")], ["long_line"], "en");
  assert.equal(fixed.text, "- Are you coming with\nus tonight to the party?");
});

test("a rewrap never breaks inside markup", () => {
  const text = `<font color="#ffe000">This line has a font tag that must stay whole and intact</font>`;
  const fixed = fixCues([cue(0, 7000, text)], ["long_line"], "en");
  assert.notEqual(fixed[0].text, text);
  for (const line of fixed[0].text.split("\n")) {
    assert.doesNotMatch(line, /<[^>]*$|^[^<]*>/, line);
  }
  assert.deepEqual(kindsOf(fixed), []);
});

test("Chinese lines join without a break between two CJK characters and split between them", () => {
  const [joined] = fixCues([cue(0, 7000, "我们今天晚上一起去看电影吧好不好呀\n朋友们")], ["long_line"], "zh-Hant");
  assert.equal(joined.text, "我们今天晚上一起去看\n电影吧好不好呀朋友们");
  const [punctuated] = fixCues([cue(0, 7000, "我们今天晚上，一起去看电影吧好不好呀朋友")], ["long_line"], "zh-Hans");
  assert.equal(punctuated.text, "我们今天晚上，\n一起去看电影吧好不好呀朋友");
});

test("a Chinese line never breaks inside a word the segmenter knows", () => {
  const [mixed] = fixCues([cue(0, 7000, "我们今天晚上一起去看电影吧好不好呀\nOK 朋友们")], ["long_line"], "zh");
  assert.equal(mixed.text, "我们今天晚上一起去看\n电影吧好不好呀 OK 朋友们", "电影 stays whole");
  const [traditional] = fixCues([cue(0, 7000, "我們先去車站買票，然後一起搭火車回家吧")], ["long_line"], "zh-Hant");
  assert.equal(traditional.text, "我們先去車站買票，\n然後一起搭火車回家吧");
});

test("a Japanese line never starts with a mark that may not begin one", () => {
  const [fixed] = fixCues([cue(0, 7000, "アイウエオカキクケコーサシスセソタチツテ")], ["long_line"], "ja");
  assert.equal(fixed.text, "アイウエオカキクケ\nコーサシスセソタチツテ");
});

test("Korean wraps at spaces, not between syllables", () => {
  const [fixed] = fixCues([cue(0, 7000, "안녕하세요 오늘 날씨가 정말 좋네요 그렇죠")], ["long_line"], "ko");
  assert.equal(fixed.text, "안녕하세요 오늘 날씨가\n정말 좋네요 그렇죠");
});

const FIXTURES: Record<string, TimedCue[]> = {
  latin: [
    cue(0, 300, "Hi"),
    cue(200, 1200, `${chars(30)} ${chars(30)}`),
    cue(1200, 1300, ""),
    cue(1300, 1500, "Well, I think we should leave before the storm"),
    cue(1500, 1700, "- Are you coming with us tonight to the party?\n- No."),
    cue(1700, 9000, `Open https://example.com/${chars(40)} now and then come back`),
    cue(1700, 1800, `<i>This italic line is long enough to need a second row</i>`),
    cue(20000, 20000, "{\\an8}Zero length but readable text that runs past one row"),
  ],
  outOfOrder: [
    cue(0, 500, "Hello"),
    cue(5000, 6000, "Later"),
    cue(600, 1500, "Sign"),
    cue(400, 4000, "Started before the sign"),
    cue(5000, 5200, "Same start as later"),
    cue(9000, 8000, "Ends before it starts"),
    cue(2000, 2100, "Short and between"),
  ],
  cjk: [
    cue(0, 400, "我们今天晚上一起去看电影吧好不好呀\n朋友们"),
    cue(300, 900, "我们今天晚上，一起去看电影吧好不好呀朋友"),
    cue(900, 1000, "アイウエオカキクケコーサシスセソタチツテ"),
    cue(1000, 1100, "안녕하세요 오늘 날씨가 정말 좋네요 그렇죠"),
    cue(1100, 1150, "<i>你好世界</i>\n<i>再见朋友们今天天气很好我们走吧</i>"),
    cue(1150, 1200, `中文 ${chars(40)} 中文`),
    cue(1200, 1250, `你好你好你好你好你好你好 世界世界 ${chars(40)}`),
    cue(5000, 4000, "倒数"),
  ],
};

function overlapCount(cues: TimedCue[]): number {
  const byStart = [...cues].sort((a, b) => a.start - b.start);
  let pairs = 0;
  byStart.forEach((first, i) => {
    for (const later of byStart.slice(i + 1)) if (later.start < first.end) pairs++;
  });
  return pairs;
}

function* kindSubsets(): Generator<QualityKind[]> {
  for (let mask = 1; mask < 1 << ALL_KINDS.length; mask++) {
    yield ALL_KINDS.filter((_, bit) => mask & (1 << bit));
  }
}

test("every fix keeps starts, cue count and words, writes at most two lines, never adds an overlap, and running it again changes nothing", () => {
  for (const [name, cues] of Object.entries(FIXTURES)) {
    for (const language of ["en", "zh-Hant", "ja", "ko"]) {
      for (const kinds of kindSubsets()) {
        const label = `${name} ${language} ${kinds.join("+")}`;
        const fixed = fixCues(cues, kinds, language);
        assert.equal(fixed.length, cues.length, label);
        fixed.forEach((after, i) => {
          assert.equal(after.start, cues[i].start, label);
          assert.equal(after.text.replace(/\s+/g, ""), cues[i].text.replace(/\s+/g, ""), label);
          if (language === "en")
            assert.equal(after.text.replace(/\s+/g, " "), cues[i].text.replace(/\s+/g, " "), label);
          if (after.text !== cues[i].text)
            assert.ok(after.text.split("\n").length <= 2, `${label} writes at most two lines`);
        });
        assert.ok(overlapCount(fixed) <= overlapCount(cues), `${label} adds no overlap`);
        assert.deepEqual(fixCues(fixed, kinds, language), fixed, `${label} is idempotent`);
      }
    }
  }
});

test("the fix leaves the input cues untouched", () => {
  const cues = FIXTURES.latin.map((item) => ({ ...item }));
  fixCues(cues, ALL_KINDS, "en");
  assert.deepEqual(cues, FIXTURES.latin);
});

test("batch measurements and native breaks agree with the subtitle decoder and wrapper", () => {
  const texts = [
    " \uFEFF🌍 Well,\t   I think we should leave before the storm   ",
    `${chars(42)}${chars(150, " ")}${chars(42)}`,
    `${chars(20)} \u00a0${chars(20)}\t\t${chars(20)}`,
    `\u0085${chars(35, "กี่")}\u0085`,
    "🗺️\r\n  한글  漢字  A-Z\n  ",
    "\u200F",
    "<i></i>",
    "&nbsp;",
    "",
    " ",
    "\n \t\r\n\uFEFF",
    "\u0E31\n",
    "&#x41;",
    ...Object.values(FIXTURES)
      .flat()
      .map(({ text }) => text),
  ];
  for (const language of ["en", "ja", "zh", "ko", "th"]) {
    const limits = limitsFor(language);
    const batch = measureTexts(texts, limits, true);
    if (native && language === "en") assert.ok(batch[0].wrapped?.includes("\n"));
    texts.forEach((text, index) => {
      const { wrapped, ...widths } = batch[index];
      assert.deepEqual(widths, measureText(text, limits), `${language} ${text}`);
      if (wrapped !== undefined) assert.equal(wrapped, rewrapLongLines(text, limits), text);
    });
  }
});

test("assessment counts match a separate fix and recheck, including new widths and tied starts", () => {
  for (const language of ["en", "ja", "zh", "th"]) {
    const cues = Object.values(FIXTURES).flat();
    const flags = checkCues(cues, language);
    const after = checkCues(fixCues(cues, ALL_KINDS, language), language);
    const counts = ALL_KINDS.flatMap((kind) => {
      const found = flags.filter((flag) => flag.kind === kind);
      const fixable = found.filter(({ index }) => !after.some((f) => f.index === index && f.kind === kind)).length;
      return found.length ? [{ kind, count: found.length, fixable }] : [];
    });
    assert.deepEqual(assessCues(cues, language), { flags, counts });
  }
});
