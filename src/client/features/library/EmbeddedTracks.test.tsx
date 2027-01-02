import test from "node:test";
import assert from "node:assert/strict";
import type { ExtractionPreview, ListedEmbeddedTrack } from "../../../shared/embedded-subtitles";
import { renderPage } from "../../test-render";
import { EmbeddedTrackRow } from "./EmbeddedTrackRow";
import { Preview } from "./ExtractSubtitlesDialog";

const track = (partial: Partial<ListedEmbeddedTrack> = {}): ListedEmbeddedTrack => ({
  index: 2,
  codec: "subrip",
  language: "eng",
  resolvedLanguage: "en",
  title: null,
  isDefault: false,
  isForced: false,
  isHearingImpaired: false,
  isBitmap: false,
  cues: 900,
  format: "srt",
  kind: "full",
  fileName: "Serenity.eng.srt",
  fileState: "free",
  ...partial,
});

const row = (partial: Partial<ListedEmbeddedTrack>, allowed = true) =>
  renderPage(
    <ul>
      <EmbeddedTrackRow
        videoPath="/media/Serenity.mkv"
        revision="r"
        track={track(partial)}
        picked={false}
        canExtract={allowed}
        canTranslate={allowed}
        onToggle={() => {}}
      />
    </ul>,
  );

test("a text track names its language, kind and file, and can be picked, previewed and translated", () => {
  const page = row({ isDefault: true, title: "Dialogue" });
  assert.match(page.text, /English · Full · Default · SRT Dialogue Saves as Serenity\.eng\.srt/);
  assert.match(page.html, /type="checkbox"/);
  assert.deepEqual(page.buttons, ["Preview", "Extract and translate…"]);
});

test("an image track says why it is skipped and offers nothing", () => {
  const page = row({ isBitmap: true, format: null, codec: "hdmv_pgs_subtitle", fileName: null });
  assert.match(page.text, /Image-based subtitle — OCR required, extraction skipped\./);
  assert.doesNotMatch(page.html, /type="checkbox"/);
  assert.deepEqual(page.buttons, []);
});

test("an extracted track is translated from its file, and a taken name is left alone", () => {
  const extracted = row({ fileState: "extracted" });
  assert.match(extracted.text, /Extracted as Serenity\.eng\.srt/);
  assert.deepEqual(extracted.buttons, ["Preview", "Translate…"]);
  const taken = row({ fileState: "taken" });
  assert.match(taken.text, /Serenity\.eng\.srt already exists and is not replaced/);
  assert.match(taken.html, /disabled=""[^>]*>Extract and translate…/);
});

test("Chinese of an unknown script says so instead of guessing", () => {
  assert.match(row({ resolvedLanguage: "zh", language: "chi" }).text, /Chinese \(script unknown\)/);
});

test("in a folder that cannot be written nothing can be picked", () => {
  assert.match(row({}, false).html, /<input type="checkbox"[^>]*disabled=""/);
});

const preview = (partial: Partial<ExtractionPreview> = {}): ExtractionPreview => ({
  videos: 30,
  extract: { videos: 22, tracks: 25 },
  alreadySaved: 4,
  pictureOnly: 3,
  noTrack: 0,
  unreadable: 0,
  notWritable: 1,
  examples: [{ video: "Serenity.mkv", files: ["Serenity.eng.srt"] }],
  ...partial,
});

const show = (props: Partial<Parameters<typeof Preview>[0]>) =>
  renderPage(<Preview preview={undefined} loading={false} error={null} onRetry={() => {}} {...props} />);

test("the bulk preview counts what is written and what is left out, and explains a read-only folder", () => {
  const { text } = show({ preview: preview() });
  assert.match(text, /25 subtitle files will be saved beside their videos/);
  assert.match(text, /Image subtitles only \(OCR required\) 3/);
  assert.match(text, /Folder not writable 1 SubSmelt can’t write to some folders/);
  assert.match(text, /Serenity\.eng\.srt and 21 more videos/);
  assert.doesNotMatch(text, /No matching text track/);
});

test("the bulk preview shows its wait, its empty case and a failure with a retry", () => {
  assert.match(show({ loading: true }).text, /Checking the videos/);
  assert.match(
    show({ preview: preview({ extract: { videos: 0, tracks: 0 }, examples: [] }) }).text,
    /Nothing to extract/,
  );
  const failed = show({ error: "Folder not found" });
  assert.match(failed.text, /Folder not found/);
  assert.deepEqual(failed.buttons, ["Retry"]);
});
