import test from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../../test-render";
import { makeYoutubePlaylist } from "../../test-fixtures";
import type { TFunction } from "../../i18n";
import type { YoutubeVideo } from "../../types";
import { retryAllMessage } from "./NeedsAttention";
import { PlaylistDetail } from "./PlaylistDetail";
import { PlaylistList } from "./PlaylistList";
import type { usePlaylistActions } from "./usePlaylistActions";
import { playlistTabOf } from "./video-status";

const PL = "PLserenityTalks00000000001";
const TALKS = makeYoutubePlaylist({ id: PL, title: "Talks", folder: "Serenity/Talks" });

function video(id: string, over: Partial<YoutubeVideo>): YoutubeVideo {
  return {
    video_id: id,
    playlist_id: PL,
    title: `Harbour talk ${id}`,
    channel: "Serenity",
    duration_s: 600,
    published_at: "2026-11-30",
    added_at: null,
    status: "failed",
    skip_kind: null,
    reason: null,
    attempts: 0,
    retry_after: null,
    media_path: null,
    user_queued_at: null,
    position: 1,
    removed_at: null,
    subtitles: null,
    transcript_source: null,
    content_kind: null,
    failure: null,
    ...over,
  };
}

const UNREACHABLE = video("aaaaaaaaaa1", {
  reason: "fetch failed",
  attempts: 4,
  media_path: "YouTube/Serenity/Talks/a.m4a",
  failure: "backend_unreachable",
});
const MISSING = video("aaaaaaaaaa2", {
  reason: "ENOENT: no such file or directory, stat '/media/YouTube/Serenity/Talks/b.m4a'",
  attempts: 4,
  media_path: "YouTube/Serenity/Talks/b.m4a",
  failure: "media_missing",
});

const detail = (videos: YoutubeVideo[], show = "bad") =>
  renderPage(
    <PlaylistDetail playlist={TALKS} downloadDir="YouTube" unmounted={false} />,
    [[["youtube", "videos", PL], { videos }]],
    { path: `/youtube?playlist=${PL}&show=${show}` },
  );

test("a failed row says what went wrong, what to do, that SubSmelt has stopped, and keeps the raw message", () => {
  const page = detail([UNREACHABLE, MISSING]);

  assert.match(page.html, /role="tab" aria-selected="true"[^>]*>Needs attention/);
  assert.match(page.text, /Couldn't reach the Whisper backend/);
  assert.match(
    page.text,
    /Check that the backend is running and that its address in Settings is right, then press Retry\./,
  );
  assert.match(page.text, /Stopped after 4 attempts\. SubSmelt won't try again on its own\./);
  assert.match(
    page.text,
    /The downloaded file is missing It was moved or deleted after the download\. Retry downloads it again\./,
  );
  // The system's message stays, in the copyable monospace line.
  assert.match(page.html, /select-text font-mono[^"]*">fetch failed</);
  assert.match(page.html, /href="\/settings\?section=stt"/);
  assert.equal(page.buttons.filter((label) => label === "Retry").length, 2);
  assert.ok(page.buttons.includes("Retry all (2)"));
});

test("one failed video gets its own Retry but no Retry all, and none says nothing needs attention", () => {
  const one = detail([UNREACHABLE]);
  assert.deepEqual(
    one.buttons.filter((label) => label.startsWith("Retry")),
    ["Retry"],
  );
  assert.match(one.text, /Couldn't reach the Whisper backend/);

  const none = detail([video("aaaaaaaaaa3", { status: "done" })]);
  assert.match(none.text, /Nothing needs your attention\./);
  assert.equal(
    none.buttons.some((label) => label.startsWith("Retry")),
    false,
  );
});

test("an unrecognised failure counts its attempts in the title, and one that retries on its own says when", () => {
  const odd = detail([video("aaaaaaaaaa4", { reason: "Something odd", attempts: 3, failure: "unknown" })]);
  assert.match(odd.text, /Failed after 3 attempts SubSmelt doesn't recognise this error\./);
  assert.match(odd.text, /SubSmelt won't try again on its own\./);

  const retrying = video("aaaaaaaaaa5", {
    status: "queued",
    reason: "ERROR: Postprocessing: Conversion failed!",
    attempts: 1,
    retry_after: new Date(Date.now() + 50 * 60_000).toISOString(),
    failure: "download_failed",
  });
  const page = detail([retrying], "wait");
  assert.match(page.text, /The download failed SubSmelt tries again on its own in 50 min\./);
  assert.equal(page.buttons.includes("Retry"), false);
});

test("the playlist card's count chips are buttons that open their tab", () => {
  const playlist = makeYoutubePlaylist({
    id: PL,
    title: "Talks",
    folder: "Serenity/Talks",
    counts: { total: 12, removed: 0, byStatus: { failed: 10, done: 2 }, byKind: {} },
  });
  const page = renderPage(
    <PlaylistList
      playlists={[playlist]}
      channels={[]}
      downloadDir="YouTube"
      actions={{ isChecking: () => false } as unknown as ReturnType<typeof usePlaylistActions>}
      onOpen={() => undefined}
      onEdit={() => undefined}
    />,
  );
  assert.ok(page.buttons.includes("10 Needs attention"));
  assert.ok(page.buttons.includes("2 Done"));
  assert.match(page.html, /<button type="button" class="group inline-flex min-h-touch/);

  assert.equal(playlistTabOf("bad"), "bad");
  assert.equal(playlistTabOf("blockedNotes"), "blockedNotes");
  assert.equal(playlistTabOf("nonsense"), "all");
  assert.equal(playlistTabOf(null), "all");
});

test("the Retry all toast says how many were queued and why any were left", () => {
  const t = ((key: string, options?: { count?: number }) => `${key}(${options?.count ?? ""})`) as unknown as TFunction;
  assert.equal(
    retryAllMessage({ queued: 8, removed: 1, otherPlaylist: 1 }, t),
    "youtube.retryAll.queued(8) youtube.retryAll.removed(1) youtube.retryAll.otherPlaylist(1)",
  );
  assert.equal(retryAllMessage({ queued: 0, removed: 0, otherPlaylist: 0 }, t), "youtube.retryAll.none()");
});
