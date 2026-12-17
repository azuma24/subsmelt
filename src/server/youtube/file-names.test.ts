import test from "node:test";
import assert from "node:assert/strict";
import { cleanTitle, freeStem } from "./file-names.js";

test("a title becomes a name every share accepts, in plain ASCII punctuation", () => {
  assert.equal(
    cleanTitle("Introducing: Serenity Remote | KVM Now Native", "id"),
    "Introducing - Serenity Remote - KVM Now Native",
  );
  assert.equal(cleanTitle('What is "AnKor"? <Part 1/2> *new*', "id"), "What is AnKor Part 12 new");
  assert.equal(cleanTitle("Ends with dots...", "id"), "Ends with dots");
  assert.equal(cleanTitle("Serenity 7.4 release", "id"), "Serenity 7.4 release");
  assert.equal(cleanTitle("CON", "id"), "CON_");
});

test("letters of every script stay, including their own punctuation", () => {
  assert.equal(cleanTitle("錨點：第一集｜介紹", "id"), "錨點：第一集｜介紹");
});

test("a title with nothing left falls back to the video id", () => {
  assert.equal(cleanTitle("???", "abc123"), "abc123");
  assert.equal(cleanTitle("", "abc123"), "abc123");
});

test("a long title is cut to 120 bytes without splitting a character", () => {
  const cut = cleanTitle("錨".repeat(100), "id");
  assert.equal(Buffer.byteLength(cut), 120);
  assert.equal(cut, "錨".repeat(40));
});

test("a title another video already holds in the folder is numbered", () => {
  assert.equal(freeStem([], "Talk"), "Talk");
  assert.equal(freeStem(["Talk.mp4", "Talk.eng.srt"], "Talk"), "Talk (2)");
  assert.equal(freeStem(["Talk.info.json", "Talk (2).mp4"], "Talk"), "Talk (3)");
  assert.equal(freeStem(["talk.MP4"], "Talk"), "Talk (2)", "a share may not tell case apart");
});

test("a title is numbered when it and another would claim each other's files", () => {
  assert.equal(freeStem(["Talk.part 2.mp4"], "Talk"), "Talk (2)");
  assert.equal(freeStem(["Talk.mp4"], "Talk.part 2"), "Talk-part 2");
  assert.equal(freeStem(["Serenity 7.mp4", "Serenity 7-4.mp4"], "Serenity 7.4"), "Serenity 7-4 (2)");
  assert.equal(freeStem(["Talker.mp4"], "Talk"), "Talk");
});

test("a video keeps the name it already holds", () => {
  assert.equal(freeStem(["Talk.info.json"], "Talk", "Talk"), "Talk");
});
