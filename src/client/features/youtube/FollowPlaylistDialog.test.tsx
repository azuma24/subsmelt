import test from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../../test-render";
import { makeYoutubePlaylist } from "../../test-fixtures";
import { FollowPlaylistDialog } from "./FollowPlaylistDialog";
import { PlaylistList } from "./PlaylistList";
import type { usePlaylistActions } from "./usePlaylistActions";

const playlist = (secondBrainExport: boolean) =>
  makeYoutubePlaylist({ id: "PL-Smx9IA029hG4XKsjwo6psQhtDfsosa8", title: "AI", secondBrainExport });

const dialog = (edited?: ReturnType<typeof playlist>) =>
  renderPage(
    <FollowPlaylistDialog
      playlist={edited}
      tasks={[]}
      folderRoot="/media/YouTube"
      onClose={() => undefined}
      onSaved={() => undefined}
    />,
  );

const shareBox = (html: string) => {
  const label = html.indexOf("Share with knowledge base");
  const input = html.lastIndexOf("<input", label);
  return html.slice(input, html.indexOf(">", input) + 1);
};

test("the share switch sits outside More, off for a new follow, and says what on and off do", () => {
  const { html, text, buttons } = dialog();
  assert.ok(html.indexOf("Share with knowledge base") < html.indexOf("<details"));
  assert.doesNotMatch(shareBox(html), /checked/);
  assert.match(text, /Notes are written for every playlist either way\./);
  assert.match(text, /When this is on, the playlist is listed as shared, so outside tools that ask SubSmelt/);
  assert.match(text, /When it is off, those tools stop reading it\. Nothing is deleted on either side/);
  assert.ok(buttons.includes("How other tools read these notes"));
});

test("editing shows the playlist's saved share choice", () => {
  assert.match(shareBox(dialog(playlist(true)).html), /checked/);
  assert.doesNotMatch(shareBox(dialog(playlist(false)).html), /checked/);
});

test("the playlist list tags only shared playlists, with the same words as its filter", () => {
  const actions = { isChecking: () => false } as unknown as ReturnType<typeof usePlaylistActions>;
  const list = (shared: boolean) =>
    renderPage(
      <PlaylistList
        playlists={[playlist(shared)]}
        channels={[]}
        downloadDir="YouTube"
        actions={actions}
        onOpen={() => undefined}
        onEdit={() => undefined}
      />,
    ).text;
  assert.equal((list(true).match(/Shared with knowledge base/g) ?? []).length, 2);
  assert.equal((list(false).match(/Shared with knowledge base/g) ?? []).length, 1);
});

test("new follows offer creator subtitles above More and edits keep the saved source strategy", () => {
  const { html, text } = dialog();
  assert.match(html, /value="creator_source" selected=""/);
  assert.ok(html.indexOf("Subtitle source") < html.indexOf("<details"));
  assert.match(text, /Whisper runs only if no usable creator subtitles/);
  assert.match(text, /detects the source language for each video/);
  assert.match(text, /Add a language/);
  assert.match(html, /<option value="sw">Swahili<\/option>/);
  assert.match(html, /<option value="tw">Twi<\/option>/);
  assert.match(html, /<option value="other">Other language/);
  for (const captions of ["prefer_youtube", "whisper_only", "creator_source"] as const) {
    assert.match(dialog({ ...playlist(true), captions }).html, new RegExp(`value="${captions}" selected=""`));
  }
});
