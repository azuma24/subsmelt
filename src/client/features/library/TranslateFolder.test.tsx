import test from "node:test";
import assert from "node:assert/strict";
import { type Bundle, createI18n } from "../../i18n";
import en from "../../locales/en/translation.json";
import { renderPage } from "../../test-render";
import { makeJob } from "../../test-fixtures";
import type { FolderTranslationPreview as Preview, TranslationBatch } from "../../../shared/translation-batches";
import { FolderTranslationPreview } from "./FolderTranslationPreview";
import { batchCancelMessage, QueueBand } from "./QueueBand";
import { TranslateFolderButton } from "./TranslateFolderDialog";

const preview = (partial: Partial<Preview> = {}): Preview => ({
  source: { kind: "language", language: "en", otherLanguages: true },
  videos: 2265,
  translate: { sidecar: 812, fallback: 164, embedded: 74 },
  extract: 0,
  skip: { alreadyTarget: 262, alreadyQueued: 0, noSubtitle: 610, pictureOnly: 343, notWritable: 0 },
  estimate: { inputTokens: 30_000_000, outputTokens: 10_000_000, costUsd: 12.5, basis: "history", budget: null },
  ...partial,
});

const renderPreview = (props: Partial<Parameters<typeof FolderTranslationPreview>[0]>) =>
  renderPage(
    <FolderTranslationPreview
      preview={undefined}
      loading={false}
      error={null}
      onRetry={() => {}}
      targetLanguageName="Japanese"
      videosInScope={2265}
      {...props}
    />,
  ).text;

test("the preview counts what will translate by source, and only the skip reasons that apply", () => {
  const text = renderPreview({ preview: preview() });
  assert.match(text, /1,050 subtitles will be translated/);
  assert.match(text, /From a subtitle in English 812/);
  assert.match(text, /From another language \(no English\) 164/);
  assert.match(text, /From a text subtitle inside the video 74/);
  assert.match(text, /Already in Japanese 262/);
  assert.match(text, /Picture subtitles only \(need OCR\) 343/);
  assert.doesNotMatch(text, /Already queued|not writable/);
  assert.match(text, /about 40.00M tokens, about \$12.50/);
});

test("the preview asks for a language first, then shows the wait, the empty case and a failure", () => {
  assert.match(renderPreview({ targetLanguageName: null }), /Choose a language to see what will be translated/);
  assert.match(renderPreview({ loading: true }), /Checking 2,265 videos… A large folder can take a minute/);
  const empty = renderPreview({
    preview: preview({ translate: { sidecar: 0, fallback: 0, embedded: 0 } }),
  });
  assert.match(empty, /0 Nothing to translate/);
  assert.doesNotMatch(empty, /Estimate/);
  assert.match(renderPreview({ error: "Folder not found" }), /Couldn't check this folder: Folder not found Retry/);
});

test("videos that hold the language already are counted as saved, not translated", () => {
  const none = { sidecar: 0, fallback: 0, embedded: 0 };
  const text = renderPreview({ preview: preview({ translate: none, extract: 12 }) });
  assert.match(text, /0 Nothing to translate, but some videos hold the language already/);
  assert.match(text, /Already inside the video in Japanese \(saved, not translated\) 12/);
  assert.doesNotMatch(text, /Try another language|Estimate/);
});

test("an estimate over the month's token budget warns before queueing", () => {
  const text = renderPreview({
    preview: preview({
      estimate: {
        inputTokens: 900,
        outputTokens: 300,
        costUsd: null,
        basis: "default",
        budget: { monthlyTokens: 1_000, monthTokens: 500 },
      },
    }),
  });
  assert.match(text, /about 1,200 tokens\. A rough guess/);
  assert.match(text, /More than this month's budget: 500 of 1,000 tokens left/);
});

test("the folder header offers the dialog, which renders nothing until opened", () => {
  const page = renderPage(<TranslateFolderButton folder="Movies" onOpenSettings={() => {}} />);
  assert.deepEqual(page.buttons, ["Translate folder…"]);
  assert.match(page.html, /<dialog[^>]*aria-labelledby="translate-folder-title"[^>]*><\/dialog>/);
});

const batch = (partial: Partial<TranslationBatch> = {}): TranslationBatch => ({
  id: 1,
  folder: "Movies",
  scope: "subfolders",
  taskId: 4,
  targetLang: "Japanese",
  langCode: "ja",
  state: "running",
  createdAt: "2026-12-02 10:00:00",
  total: 1050,
  settled: 230,
  translating: 1,
  failed: 0,
  ...partial,
});

test("the queue band gives each folder translation its own line with progress and controls", () => {
  const jobs = [makeJob({ id: 1, status: "pending", batch_id: 1 }), makeJob({ id: 2, status: "pending" })];
  const render = (batches: TranslationBatch[]) =>
    renderPage(
      <QueueBand
        jobs={jobs}
        batches={batches}
        dependencyWaits={[]}
        queueRunning
        runOnly={null}
        waitingFor={null}
        onRunAll={() => {}}
        onStop={() => {}}
        busy={false}
      />,
    );
  const running = render([batch()]);
  assert.match(running.text, /Batch Movies → Japanese 230 \/ 1,050 Low priority: new files in other folders go first/);
  assert.match(running.text, /1 more in queue/, "the batch's own jobs are counted on its line");
  assert.match(running.html, /<progress[^>]*max="1050"[^>]*value="230"/);
  assert.deepEqual(running.buttons.slice(-2), ["Pause batch", "Cancel batch"]);

  const paused = render([batch({ state: "paused", failed: 3 })]);
  assert.match(paused.text, /230 \/ 1,050 · 3 failed Paused/);
  assert.deepEqual(paused.buttons.slice(-2), ["Resume", "Cancel batch"]);
});

test("cancelling counts the translation in progress apart from the ones still waiting", () => {
  const { t } = createI18n({ language: "en", fallback: "en", bundles: { en: en as Bundle } });
  const format = (n: number) => n.toLocaleString("en");
  assert.equal(
    batchCancelMessage(batch(), t, format),
    "819 translations still waiting are removed. 1 translation in progress stops and can be retried later. Translations already finished stay.",
  );
  assert.equal(
    batchCancelMessage(batch({ total: 3, settled: 2, translating: 1 }), t, format),
    "1 translation in progress stops and can be retried later. Translations already finished stay.",
  );
});
