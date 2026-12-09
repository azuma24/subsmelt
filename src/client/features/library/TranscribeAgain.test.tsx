import test from "node:test";
import assert from "node:assert/strict";
import { createI18n, type Bundle } from "../../i18n";
import en from "../../locales/en/translation.json";
import { renderPage, SeededError } from "../../test-render";
import type { TranscribeAgainPlan } from "../../../shared/transcribe-again";
import { SubtitleLanguages } from "./PanelSections";
import { TranscribeAgainForm } from "./TranscribeAgainDialog";
import { againToast } from "./transcribe-again";

const video = "/media/Serenity/Show.mkv";
const kor = {
  path: "/media/Serenity/Show.kor.srt",
  name: "Show.kor.srt",
  editedSince: false,
  stamp: "120:1",
  language: "ko",
};
const chi = {
  path: "/media/Serenity/Show.chi.srt",
  name: "Show.chi.srt",
  editedSince: false,
  stamp: "130:2",
  targetLang: "Traditional Chinese",
};
const fra = {
  path: "/media/Serenity/Show.fra.srt",
  name: "Show.fra.srt",
  editedSince: true,
  stamp: "140:3",
  targetLang: "French",
};

const plan = (partial: Partial<TranscribeAgainPlan> = {}): TranscribeAgainPlan => ({
  transcript: kor,
  newName: null,
  translations: [chi, fra],
  blocker: null,
  ...partial,
});

function renderForm(seed: TranscribeAgainPlan | SeededError | undefined, transcript = kor) {
  return renderPage(
    <TranscribeAgainForm video={video} transcript={transcript} titleId="again-title" onDone={() => {}} />,
    seed === undefined ? [] : [[["transcribe-again-plan", video, transcript.path, ""], seed]],
  );
}

const submit = (html: string) => /<button type="submit"([^>]*)>([\s\S]*?)<\/button>/.exec(html);
const checkbox = (html: string, name: string) => {
  const row = html.split("<li").find((part) => part.includes(`>${name}<`)) ?? "";
  return /<input type="checkbox"([^>]*)>/.exec(row)?.[1] ?? "";
};

test("the dialog says what the transcript was heard as and offers no language until one is chosen", () => {
  const page = renderForm(plan());
  assert.match(page.text, /Show\.kor\.srt was transcribed as Korean\./);
  assert.match(page.html, /<option value="" disabled="" selected="">Choose a language<\/option>/);
  assert.match(page.text, /Korean \(current transcript\)/);
  assert.match(page.text, /Auto-detect/);
  assert.match(submit(page.html)?.[1] ?? "", /disabled/);
});

test("each file says what happens to it, and the button names the outcome", () => {
  const page = renderForm(plan());
  assert.match(page.text, /Show\.kor\.srt Replaced\. The new transcript is named after the language Whisper hears\./);
  assert.match(page.text, /Show\.chi\.srt Translation to Traditional Chinese · removed/);
  assert.match(
    page.text,
    /Show\.fra\.srt Edited since Translation to French · kept\. It was changed after it was translated/,
  );
  assert.match(checkbox(page.html, "Show.chi.srt"), /checked/);
  assert.doesNotMatch(checkbox(page.html, "Show.fra.srt"), /checked/);
  assert.equal(submit(page.html)?.[2], "Transcribe again and remove 1 translation");
  assert.match(page.text, /Nothing is removed until the new transcript is written/);
});

test("a picked language names the new transcript, or says the old one is written over", () => {
  assert.match(renderForm(plan({ newName: "Show.jpn.srt" })).text, /Removed\. The new transcript is Show\.jpn\.srt\./);
  assert.match(renderForm(plan({ newName: "Show.kor.srt" })).text, /Written over by the new transcript\./);
});

test("a translation whose name the new transcript takes is replaced with it, and says so", () => {
  const page = renderForm(plan({ newName: "Show.chi.srt" }));
  assert.match(page.text, /Show\.chi\.srt Translation to Traditional Chinese · Written over by the new transcript\./);
  assert.match(checkbox(page.html, "Show.chi.srt"), /disabled=""[^>]*checked=""/);
  const edited = renderForm(plan({ newName: "Show.fra.srt" }));
  assert.match(
    edited.text,
    /Show\.fra\.srt Edited since Translation to French · You changed it after SubSmelt wrote it/,
  );
  assert.doesNotMatch(checkbox(edited.html, "Show.fra.srt"), /checked|disabled/);
});

test("an edited transcript waits for a tick before it is replaced", () => {
  const edited = { ...kor, editedSince: true };
  const page = renderForm(plan({ transcript: edited }), edited);
  assert.doesNotMatch(checkbox(page.html, "Show.kor.srt"), /checked|disabled/);
  assert.match(page.text, /Tick it to replace it anyway; your changes are lost\./);
});

test("with no translations the list says so and the button replaces only the transcript", () => {
  const page = renderForm(plan({ translations: [] }));
  assert.match(page.text, /No translations were made from this transcript\./);
  assert.equal(submit(page.html)?.[2], "Transcribe again and replace the transcript");
});

test("while the files load, rows in the list's own layout stand in", () => {
  const page = renderForm(undefined);
  assert.match(page.text, /Loading…/);
  assert.doesNotMatch(page.text, /Show\.chi\.srt/);
  assert.match(submit(page.html)?.[1] ?? "", /disabled/);
});

test("a list that cannot load says why and offers Retry", () => {
  const page = renderForm(new SeededError("The media folder is not mounted"));
  assert.match(page.text, /Could not list the files: The media folder is not mounted/);
  assert.ok(page.buttons.includes("Retry"));
});

test("what stops the work now is said with what to do", () => {
  const page = renderForm(plan({ blocker: { code: "translation_active", name: "Show.chi.srt" } }));
  assert.match(page.text, /Show\.chi\.srt is waiting or being translated from this transcript\. Stop it or remove it/);
});

test("the action sits beside a transcript SubSmelt made, and nowhere else", () => {
  const subtitle = { srtPath: kor.path, srtName: kor.name, tasks: [] };
  const again = { video, transcript: kor, progress: undefined, onStop: () => {} };
  const withAction = renderPage(
    <SubtitleLanguages subtitle={subtitle} jobsById={new Map()} showName onPreview={() => {}} again={again} />,
  );
  const without = renderPage(
    <SubtitleLanguages subtitle={subtitle} jobsById={new Map()} showName onPreview={() => {}} />,
  );
  assert.ok(withAction.buttons.includes("Transcribe again as…"));
  assert.ok(!without.buttons.includes("Transcribe again as…"));
});

test("while it transcribes, the transcript shows how far it got and offers Cancel", () => {
  const subtitle = { srtPath: kor.path, srtName: kor.name, tasks: [] };
  const progress = { postAction: "transcribe_only" as const, stage: "transcribing" as const, pct: 40 };
  const page = renderPage(
    <SubtitleLanguages
      subtitle={subtitle}
      jobsById={new Map()}
      showName
      onPreview={() => {}}
      again={{ video, transcript: kor, progress, onStop: () => {} }}
    />,
  );
  assert.ok(!page.buttons.includes("Transcribe again as…"));
  assert.match(page.text, /40%/);
  assert.ok(page.buttons.includes("Cancel"));
});

const { t } = createI18n({ language: "en", fallback: "en", bundles: { en: en as Bundle } });

test("the toast at the end says what was replaced, removed, kept and queued", () => {
  const done = againToast(
    "transcription:work",
    {
      input: video,
      status: "succeeded",
      replacing: true,
      replaced: {
        from: "Show.kor.srt",
        to: "Show.jpn.srt",
        removed: ["Show.chi.srt"],
        kept: ["Show.fra.srt"],
        queued: 2,
      },
    },
    t,
  );
  assert.deepEqual(done, {
    tone: "success",
    message:
      "Show.kor.srt replaced by Show.jpn.srt. Removed 1 translation. Kept Show.fra.srt. Queued 2 new translations.",
  });
  const same = againToast(
    "transcription:work",
    {
      status: "succeeded",
      replacing: true,
      replaced: { from: "Show.kor.srt", to: "Show.kor.srt", removed: [], kept: [], queued: 0 },
    },
    t,
  );
  assert.equal(same?.message, "Show.kor.srt transcribed again.");
});

test("a failed or stopped run says nothing was removed, and other work says nothing", () => {
  const failed = againToast(
    "transcription:work",
    { input: video, status: "failed", replacing: true, error: "The audio could not be decoded" },
    t,
  );
  assert.deepEqual(failed, {
    tone: "error",
    message: "Show.mkv was not transcribed again (The audio could not be decoded). Nothing was removed.",
  });
  assert.equal(
    againToast("transcription:work", { input: video, status: "cancelled", replacing: true }, t)?.message,
    "Stopped transcribing Show.mkv again. Nothing was removed.",
  );
  assert.equal(againToast("transcription:work", { input: video, status: "failed" }, t), null);
  assert.equal(againToast("transcription:work", { input: video, status: "running", replacing: true }, t), null);
});
