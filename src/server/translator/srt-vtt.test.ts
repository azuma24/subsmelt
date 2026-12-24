import test from "node:test";
import assert from "node:assert/strict";
import { native } from "../native.js";
import { convertSubtitle } from "./convert.js";
import { formatTimestamp, parseSrtVtt, parseTimestamp, stringifySubtitle } from "./srt-vtt.js";

const SRT =
  "1\n00:00:01,000 --> 00:00:04,000\nHello world\n\n2\n00:00:05,500 --> 00:00:08,000\nSecond line\nwith a break\n";

test("srt parses to numbered cues in milliseconds and stringifies back byte for byte", () => {
  const nodes = parseSrtVtt(SRT);
  assert.deepEqual(nodes, [
    { type: "cue", data: { start: 1000, end: 4000, text: "Hello world" } },
    { type: "cue", data: { start: 5500, end: 8000, text: "Second line\nwith a break" } },
  ]);
  assert.equal(stringifySubtitle(nodes, "SRT"), SRT);
});

test("srt to vtt adds the header and switches the millisecond separator", () => {
  assert.equal(
    stringifySubtitle(parseSrtVtt(SRT), "WebVTT"),
    "WEBVTT\n\n1\n00:00:01.000 --> 00:00:04.000\nHello world\n\n2\n00:00:05.500 --> 00:00:08.000\nSecond line\nwith a break\n",
  );
});

test("vtt keeps its header block and cue settings, and skips NOTE, STYLE, REGION and identifiers", () => {
  const vtt = [
    "WEBVTT - Example",
    "Kind: captions",
    "",
    "STYLE",
    "::cue { color: yellow }",
    "",
    "REGION",
    "id:bottom",
    "width:40%",
    "",
    "NOTE check the names",
    "",
    "intro",
    "00:00:01.000 --> 00:00:02.000 align:start position:10%",
    "Hello",
    "",
    "2",
    "00:00:03.000 --> 00:00:04.500",
    "Second line",
    "with a break",
    "",
    "NOTE a note between cues",
    "",
    "00:00:05.000 --> 00:00:06.000",
    "Bye",
    "",
  ].join("\r\n");
  const nodes = parseSrtVtt(vtt);
  assert.deepEqual(nodes, [
    { type: "header", data: "WEBVTT - Example\nKind: captions" },
    { type: "cue", data: { start: 1000, end: 2000, text: "Hello", settings: "align:start position:10%" } },
    { type: "cue", data: { start: 3000, end: 4500, text: "Second line\nwith a break" } },
    { type: "cue", data: { start: 5000, end: 6000, text: "Bye" } },
  ]);
  assert.equal(
    stringifySubtitle(nodes, "WebVTT"),
    "WEBVTT - Example\nKind: captions\n\n1\n00:00:01.000 --> 00:00:02.000 align:start position:10%\nHello\n\n2\n00:00:03.000 --> 00:00:04.500\nSecond line\nwith a break\n\n3\n00:00:05.000 --> 00:00:06.000\nBye\n",
  );
  // SRT output drops the header and the settings.
  assert.equal(
    stringifySubtitle(nodes, "SRT"),
    "1\n00:00:01,000 --> 00:00:02,000\nHello\n\n2\n00:00:03,000 --> 00:00:04,500\nSecond line\nwith a break\n\n3\n00:00:05,000 --> 00:00:06,000\nBye\n",
  );
});

test("a blank line inside a cue stays in its text; the next cue's index is not", () => {
  const srt = "1\n00:00:01,000 --> 00:00:02,000\nFirst\n\nstill first\n2\n00:00:03,000 --> 00:00:04,000\nSecond\n";
  assert.deepEqual(
    parseSrtVtt(srt).map((node) => node.type === "cue" && node.data.text),
    ["First\n\nstill first", "Second"],
  );
});

test("a NOTE at the start of WebVTT cue text is dialogue", () => {
  const vtt = "WEBVTT\n\n00:01.000 --> 00:02.000\nNOTE TO SELF\nDialogue\n\nNOTE real comment\n";
  assert.deepEqual(
    parseSrtVtt(vtt)
      .filter((node) => node.type === "cue")
      .map((node) => node.data.text),
    ["NOTE TO SELF\nDialogue"],
  );
});

test("a BOM, a timing line without an index, an empty cue and junk lines are all tolerated", () => {
  const srt =
    "﻿00:00:01,000 --> 00:00:02,000\nA\n\nnot a cue\nat all\n\n2\n00:00:03,000 --> 00:00:04,000\n\n3\n01:02:03,004 --> 01:02:05,006\nC\n";
  assert.deepEqual(parseSrtVtt(srt), [
    { type: "cue", data: { start: 1000, end: 2000, text: "A\n\nnot a cue\nat all" } },
    { type: "cue", data: { start: 3000, end: 4000, text: "" } },
    { type: "cue", data: { start: 3_723_004, end: 3_725_006, text: "C" } },
  ]);
  assert.deepEqual(parseSrtVtt("not a subtitle at all"), []);
  assert.deepEqual(parseSrtVtt(""), []);
});

test("timestamps accept short forms and format past 99 hours", () => {
  assert.equal(parseTimestamp("01:02.5"), 62_500);
  assert.equal(parseTimestamp("1:02:03,45"), 3_723_450);
  assert.throws(() => parseTimestamp("nope"), /Invalid SRT or VTT time format/);
  assert.equal(formatTimestamp(360_000_000), "100:00:00,000");
  assert.equal(formatTimestamp(-5, "WebVTT"), "00:00:00.000");
  assert.equal(formatTimestamp(Number.NaN), "00:00:00,000");
});

test("stringify takes cue-like objects with string times, as the translator builds them", () => {
  const out = stringifySubtitle(
    [{ type: "cue", data: { start: "00:00:01,000", end: "00:00:02,000", text: "x" } }],
    "SRT",
  );
  assert.equal(out, "1\n00:00:01,000 --> 00:00:02,000\nx\n");
});

test("native and source-only parsing preserve blank cues, Unicode and settings through conversion", () => {
  const input = [
    "\uFEFFWEBVTT - 字幕",
    "Language: ja",
    "",
    "name",
    "00:00.0 --> 00:01.25 align:start",
    "",
    "2",
    "1:02:03,4 --> 100:01:59.999 position:10%",
    "<i>🐈</i>",
    "",
    "次の行",
    "",
  ].join("\r\n");
  const cues = [
    { type: "cue", data: { start: 0, end: 1250, settings: "align:start", text: "" } },
    { type: "cue", data: { start: 3723400, end: 360119999, settings: "position:10%", text: "<i>🐈</i>\n\n次の行" } },
  ];
  assert.deepEqual(parseSrtVtt(input), [{ type: "header", data: "WEBVTT - 字幕\nLanguage: ja" }, ...cues]);
  for (const [to, format] of [
    ["srt", "SRT"],
    ["vtt", "WebVTT"],
  ] as const) {
    const expected = stringifySubtitle(cues, format);
    assert.equal(convertSubtitle(input, "vtt", to), expected);
    if (native) assert.equal(native.convertSubtitles(input, true, to === "vtt"), expected);
  }
  if (native)
    assert.deepEqual(
      native.parseSubtitles(input, true)?.texts,
      cues.map((cue) => cue.data.text),
    );
});

test("a late malformed timing reports the original line only once and retains earlier cues", () => {
  const input = SRT + "\n3\n00:61:00,000 --> 00:61:02,000\nthird\n\n4\nnope --> 03:00.000\n";
  const invalid: number[] = [];
  const parsed = parseSrtVtt(input, "SRT", (line) => invalid.push(line));
  assert.deepEqual(invalid, [11, 15]);
  assert.equal(parsed.length, 3);
  if (native) assert.equal(native.parseSubtitles(input, false), null);
});

test("unpaired surrogates survive an in-memory parse and conversion", () => {
  const input = SRT.replace("Hello", "\ud800");
  assert.equal(stringifySubtitle(parseSrtVtt(input), "SRT"), input);
  assert.equal(convertSubtitle(input, "srt", "srt"), input);
});
