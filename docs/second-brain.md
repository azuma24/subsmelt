# Knowledge-base sharing

SubSmelt writes one Markdown note per finished YouTube video into the notes
folder, for **every** followed playlist and channel. **Share with knowledge
base** on a playlist puts that playlist on a list that outside tools read to
decide which notes to take: an Obsidian vault, a search index, an MCP server
or a script of your own. Those tools are not part of SubSmelt. SubSmelt itself
never copies, sends, indexes or deletes anything because of this switch.

The app carries a short version of this page. Choose **How other tools read
these notes** on the **Notes** page, under the switch in a playlist's
**Edit** dialog, or in **Settings → YouTube**. It fills in your server's
address and shows which playlists are shared right now.

## Connect a knowledge base in 5 minutes

In this tutorial we share one playlist and read its notes, first as files and
then over the HTTP API. You need a running SubSmelt that follows at least one
playlist with finished videos, and `curl`. The examples use `jq` to pick
fields out of the JSON. Leave it off to see the whole answer.

If SubSmelt runs on another machine, replace the loopback address below with
its IP address. Set the server address in your shell.

```sh
SUBSMELT=http://127.0.0.1:3000
```

### 1. Turn the switch on

Open **YouTube**, open a playlist, choose **Edit**, turn on **Share with
knowledge base**, and choose **Save**. The playlist now carries the **Shared
with knowledge base** tag, and **Settings → YouTube** lists it. To share every
playlist of a channel at once, turn on **Share with knowledge base** in the
channel's heading on the YouTube page.

Ask SubSmelt which playlists are shared:

```sh
curl -s "$SUBSMELT/api/youtube/notes/sync-state" | jq .selection
```

You see the playlist you turned on:

```json
[
  {
    "playlistId": "PLserenity0000000000000000000000001",
    "title": "Serenity talks",
    "folder": "Serenity/Talks"
  }
]
```

### 2. Find the notes

Inside the container the notes folder is `/notes` (`NOTES_DIR`). On the host
it is the folder your Docker volume maps there. Run from source, it is the
folder `NOTES_DIR` names. The compose file in the
README maps `./notes`. Each playlist writes into its own subfolder below its
channel's folder, the `folder` from step 1:

```text
notes/
  Serenity/
    Talks/
      Serenity session 1 (sereni00001).md
      Serenity session 2 (sereni00002).md
  Anchor/
    Weeknight cooking/
      Weeknight session 1 (cookin00001).md
```

A playlist followed before SubSmelt 1.0.2 has its folder straight below the
notes folder until the owner moves it. See [Channel folders](#channel-folders)
for how a tool follows that move.

The **Notes** page in SubSmelt shows the same notes.

### 3. Read the notes as files

Point your tool at the subfolders of shared playlists, and only those. The
notes folder also holds the notes of playlists that are not shared, such as
`Anchor/Weeknight cooking` above. For an Obsidian vault, add or sync the
`Serenity/Talks` folder into the vault. For an indexer, give it that folder
as its source.

If the tool copies whole folders, it can read the allowed folders from
SubSmelt instead of a hand-kept list:

```sh
curl -s "$SUBSMELT/api/youtube/second-brain"
```

```json
{ "folders": ["Serenity/Talks"], "withheld": [] }
```

A playlist in `withheld` is shared, but its folder also holds notes of a
playlist that is not shared. Give it its own folder under **Edit → More
options → Folder** before a tool reads that folder. The guide in the app
flags such a playlist.

### 4. Read the notes over HTTP

A script, an MCP server or a search index that keeps its own copy reads the
change feed instead of the folder. List the changes from the start:

```sh
curl -s "$SUBSMELT/api/youtube/notes/changes?limit=100" | jq '.changes[0]'
```

Each event names one note:

```json
{
  "sequence": 1,
  "cursor": "381be852972d917d.1",
  "kind": "upsert",
  "videoId": "sereni00001",
  "playlistId": "PLserenity0000000000000000000000001",
  "notePath": "Serenity/Talks/Serenity session 1 (sereni00001).md",
  "previousNotePath": null,
  "title": "Serenity session 1",
  "reason": null,
  "at": "2026-12-08T14:54:20.472Z"
}
```

Fetch that note. The Markdown is in `content`:

```sh
curl -s "$SUBSMELT/api/youtube/notes/sereni00001" | jq -r .content
```

```markdown
---
title: "Serenity session 1"
video_id: sereni00001
...
```

### 5. Keep the copy in sync

A tool that mirrors the notes repeats four steps:

1. Read `sync-state`. Keep `selection`, the list of shared playlists, and
   `selectionRevision`.
2. Read `changes` from the start until `hasMore` is `false`, passing
   `after=nextCursor` each time. Record every event by `videoId`.
3. For each video whose newest event is an `upsert` and whose `playlistId`
   is in `selection`, fetch the note.
4. Save `nextCursor`. Then, every few minutes, read `sync-state` and
   `changes?after=` with the saved cursor. When `selectionRevision` changes,
   compare `selection` again.

When the copy is up to date, the feed answers with no changes, and
`nextCursor` equals `head`:

```sh
curl -s "$SUBSMELT/api/youtube/notes/changes?after=381be852972d917d.9"
```

```json
{"generation":"381be852972d917d","head":"381be852972d917d.9","changes":[],"nextCursor":"381be852972d917d.9","hasMore":false}
```

### 6. Turn the switch off

Turn off **Share with knowledge base** on the playlist and save. In
`sync-state` the playlist leaves `selection`, and `selectionRevision`
changes. A tool that respects the list stops taking the playlist's notes.
Nothing is deleted. The notes stay in the notes folder, and copies a tool
already made stay until that tool removes them.

## Keep shared notes private

SubSmelt has no sign-in. Anyone who can reach its address can read every
note, shared or not, and change settings. `GET /api/youtube/notes/:videoId`
serves the note of any followed playlist. Sharing is a list that tools agree
to follow, not a lock.

- Keep SubSmelt on a private network where every client is trusted.
- To reach it from elsewhere, put it behind a reverse proxy that asks for a
  sign-in.
- If you set `SUBSMELT_ALLOWED_HOSTS`, list every host and port that you and
  your tools use, IP addresses included. The list replaces the default,
  which accepts any IP address.
- Behind a proxy that asks for a sign-in, give the tool its own credentials,
  or let it call SubSmelt at its private-network address.

[docs/security.md](security.md) covers the host allow-list and the reverse
proxy setup.

## Reference

### Sharing a playlist

Open **Follow** or **Edit** on a playlist and turn on **Share with knowledge
base**. Shared playlists show a **Shared with knowledge base** tag in the
list and on their page. The **Shared with knowledge base** filter on the
playlist list shows only them, and **Settings → YouTube** lists them with
their note counts.

- A channel's heading on the YouTube page has the same switch for the whole
  channel. Turning it on shares every followed playlist of the channel, and
  turning it off stops sharing them all. Each playlist can still be set on its
  own in Edit; the heading then reads "Some playlists are shared".
  `PUT /api/youtube/channels/:key/sharing` with `{ "shared": true }` does the
  same, and `GET /api/youtube/channels` lists each channel with its playlists
  and `sharing`: `all`, `none` or `mixed`.
- A new follow starts shared when every playlist already followed from its
  channel is shared, and unshared otherwise. The Follow dialog shows the
  choice before you save.
- Playlists followed before this setting existed read as unshared.
- Turning sharing off deletes nothing. Notes already written stay in the
  notes folder, and files a tool already copied stay wherever it put them.
  Removing them from the tool or its index is a separate, deliberate step.

The value is stored on the playlist as `secondBrainExport` (`true` or
`false`). `POST /api/youtube/playlists` and `PUT /api/youtube/playlists/:id`
accept it, reject anything that is not a boolean, and an edit that leaves it
out keeps the current value. `GET /api/youtube/playlists` returns it.

### Notes page and note routes

Open **YouTube → Notes** to browse, read, and search generated Markdown notes
from followed playlists. Search also matches note content. Filter by
playlist, by **Saved**, or by **Not saved**. A note is not saved when the
notes folder is missing or read-only, or when writing it failed. SubSmelt
tries again on every worker tick and writes the note once it can. A note
deleted or moved outside SubSmelt also shows as not saved. Choose **Run
again** on its video to write it again. The reader
is read-only because a re-export can replace generated files.

`GET /api/youtube/notes` lists notes of followed playlists, shared or not.
Its query keys are `query` (searches video titles, channels, playlist titles and note
text, at most 200 characters), `playlistId` (a followed playlist), `state` (`all`, `saved` or `blocked`), `limit`
(1 to 100, default 25) and `offset`. Any other key answers 400. The answer is:

```json
{
  "notes": [
    {
      "videoId": "sereni00001",
      "title": "Serenity session 1",
      "channel": "Serenity channel",
      "playlistId": "PLserenity0000000000000000000000001",
      "playlistTitle": "Serenity talks",
      "publishedAt": "2026-11-01",
      "notePath": "Serenity/Talks/Serenity session 1 (sereni00001).md",
      "exportedAt": "2026-12-08T14:54:18.203Z",
      "status": "saved",
      "reason": null
    }
  ],
  "total": 9,
  "health": { "path": "/notes", "exists": true, "writable": true, "blocked": false },
  "countsByPlaylist": { "PLserenity0000000000000000000000001": { "saved": 4, "blocked": 0 } }
}
```

A note that is not saved has `status` `blocked`, `notePath` and `exportedAt`
`null`, and a `reason`. `health.path` is the notes folder as the server sees
it. `countsByPlaylist` ignores the filters and the page.

`GET /api/youtube/notes/:videoId` answers `{ "note": { … }, "content": "…" }`,
with `note` in the list's shape and `content` the note's Markdown. It answers
404 `{ "error": "Note not found" }` when the video has no saved note, its
playlist is not followed, or the file is outside the notes folder, missing,
not a `.md` file, or larger than 1 MiB. The default `/notes` must be mounted
writable in Docker.

### The folder allowlist

`GET /api/youtube/second-brain` returns:

```json
{
  "folders": ["Music", "Talks/AI agents"],
  "withheld": [{ "id": "PL…", "title": "AI" }]
}
```

- `folders` are paths **relative to the notes folder**, spelled the way the
  note writer names them (the playlist folder with characters Obsidian or the
  filesystem refuses replaced). The response never contains a host path.
- A mirror that copies whole folders must copy only these folders, and must
  treat a folder missing from the list as not allowed, even if it allowed it
  before.
- `withheld` lists shared playlists whose note folder is **not** in
  `folders`, because copying it would also copy notes of a playlist that is
  not shared:
  - an unshared playlist uses the same note folder (compared without
    regard to case, as on macOS and Windows), or
  - an unshared playlist's note folder is nested inside it, or
  - the folder resolves to the notes folder itself.

  Give the playlists separate folders (Edit → Folder, which moves their files and notes) to release it.

A mirror that works note by note from the change feed below does not need
this endpoint: it selects by the owning playlist's id, so shared and nested
folders cannot widen what it copies.

### Videos in more than one playlist

A video has one row and one note. The note lives in the folder of the playlist
that owns the row when the note is written. Before download, a video can still
move to another followed playlist that wants it (for example one that queues
it where its owner skipped it). Once downloaded, it stays with its owner,
unless the owner is unfollowed and another followed playlist lists the video:
then that playlist takes the row over, note included, and the change feed
reports the note under its new owner. Eligibility follows the owner: a video
owned by an unshared playlist is not mirrored even if a shared playlist
also lists it.

### Channel folders

Since SubSmelt 1.0.2 a playlist's folder is `Channel/Playlist`: one folder for
each channel below the notes folder (and below the YouTube download folder),
and one folder for each of its playlists inside. `selection[].folder`, the
allowlist's `folders` and every `notePath` therefore have one more part than
before: `Serenity/Talks/Serenity session 1 (sereni00001).md` where 1.0.1 wrote
`Talks/Serenity session 1 (sereni00001).md`.

What a tool that reads note paths must know:

- **Playlists followed before 1.0.2 move only when the owner asks.** They
  stay in their old folders, and their note paths stay as they were, until
  the owner chooses **Move into channel folder** on a playlist or **Move all
  into channel folders** on the YouTube page. New follows are in
  `Channel/Playlist` from the start. So for a while a mirror can see both
  shapes of path; `folder` in `selection` is always the one in use.
- **Each moved note is one `upsert` with `previousNotePath`**, as for any
  folder move (next section). A mirror that follows the change feed moves its
  copy. A mirror that keys notes by `videoId` needs no change at all.
- **A mirror that copies whole folders must read the allowlist again.** The
  old folder leaves `folders` and `Channel/Playlist` joins it, and
  `selectionRevision` changes. A hand-kept list of folders must be edited:
  after a move the old folder is empty, or holds only the notes of playlists
  not moved yet.
- **The channel's folder is not a unit of sharing.** `Serenity` may hold a
  shared `Serenity/Talks` and an unshared `Serenity/Latest`. Read the folders
  in `folders`, never their parent.
- **The folder keeps its name when the channel renames itself.** Only the
  owner renames a channel's folder (the channel heading's menu on the YouTube
  page), which moves each of its playlists the same way, one `upsert` with
  `previousNotePath` for each note. Two channels with one name get two
  folders, the second numbered: `Serenity` and `Serenity (2)`.
- **A playlist's own folder name is kept.** A playlist that was in `My talks`
  is in `Serenity/My talks` afterwards. A folder that had the channel's own
  name takes the playlist's title: `Serenity` becomes `Serenity/Latest`, and a
  followed channel's uploads become `Serenity/Videos`.

### When a playlist's folder moves

Edit → Folder moves a playlist's notes with its downloads, at once. Each moved
note is journaled as an `upsert` whose `notePath` is the new path and whose
`previousNotePath` is the old one, in the same transaction as the row, so a
mirror moves its copy instead of deleting it and fetching a new note. The
body is unchanged. `selection[].folder` in sync-state, its
`selectionRevision`, and the allowlist's `folders` change with the move, so a
whole-folder mirror sees the old folder leave the list and the new one join
it. When other follows share the folder, only this playlist's notes move.

Renaming a playlist (Edit → Name) changes the `title` in sync-state and in new
notes' front matter. Notes already written keep the old name until they are
written again.

### The change feed

A mirror does not have to page through every note to learn what changed.
SubSmelt keeps an append-only **journal of note changes** in its
SQLite database and serves it as a cursor feed, together with a small
sync-state endpoint that says which playlists are shared and where the
feed stands.

#### Which routes a mirror uses

| Need | Route | Cost per call |
|---|---|---|
| What changed since my cursor | `GET /api/youtube/notes/changes?after=&limit=` | One indexed query; no filesystem access, whatever the note count |
| Which playlists are shared, where the feed stands, is the notes folder there | `GET /api/youtube/notes/sync-state` | Reads the playlist setting and stats the notes folder once |
| The body of one note | `GET /api/youtube/notes/:videoId` | Reads that one file |
| Folder-level allowlist for whole-folder mirrors | `GET /api/youtube/second-brain` | Reads the playlist setting |
| Full listing for older clients, search, export health | `GET /api/youtube/notes` | Stats every candidate note |

The list route is the fallback for clients that do not read the feed.

#### Sync state

`GET /api/youtube/notes/sync-state`:

```json
{
  "generation": "3f9a1c2b7d4e6f80",
  "head": "3f9a1c2b7d4e6f80.1532",
  "selectionRevision": "a91c0d4e2b7f3a66",
  "selection": [
    { "playlistId": "PLxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "title": "Talks", "folder": "Talks" },
    { "playlistId": "UUxxxxxxxxxxxxxxxxxxxxxx", "title": "A channel", "folder": "A channel" }
  ],
  "notesRoot": { "exists": true, "writable": true }
}
```

- `selection` lists the followed playlists shared with the knowledge base,
  by id, sorted by id, with the note folder each writes into relative to the
  notes folder. A playlist that is not shared or not followed is absent.
  Select notes by `playlistId`, never by folder name: folders can be shared
  or nested, and only the owning playlist decides.
- `selectionRevision` is a hash of `selection`. It changes exactly when the
  list changes, so a mirror compares one string per poll and diffs the list
  only on a change. Selection changes never add events to the feed.
- `generation` and `head` are the journal's current generation and newest
  cursor; see below.
- `notesRoot` says whether the folder is mounted and writable, without its
  path. A missing or unwritable root is a health problem, **not** a removal
  of any note: the feed emits nothing for existing notes while the root is
  away, and a mirror must not drop anything because of it.

#### Change feed

`GET /api/youtube/notes/changes?after=<cursor>&limit=<1..100>`:

```json
{
  "generation": "3f9a1c2b7d4e6f80",
  "head": "3f9a1c2b7d4e6f80.1532",
  "changes": [
    {
      "sequence": 1531,
      "cursor": "3f9a1c2b7d4e6f80.1531",
      "kind": "upsert",
      "videoId": "iSn77jvjojA",
      "playlistId": "PLxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "notePath": "Talks/Short talk 2 (iSn77jvjojA).md",
      "previousNotePath": "Talks/Short talk (iSn77jvjojA).md",
      "title": "Short talk #2",
      "reason": null,
      "at": "2026-10-20T09:12:44.118Z"
    },
    {
      "sequence": 1532,
      "cursor": "3f9a1c2b7d4e6f80.1532",
      "kind": "unavailable",
      "videoId": "qN6OM1IzjIE",
      "playlistId": "PLxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "notePath": null,
      "previousNotePath": null,
      "title": "Teaching in the Age of AI",
      "reason": "notes_root_missing",
      "at": "2026-10-20T09:13:02.004Z"
    }
  ],
  "nextCursor": "3f9a1c2b7d4e6f80.1532",
  "hasMore": false
}
```

**Query.** `after` is a cursor the feed handed out, or omitted (or empty) to
start from the beginning of the journal. `limit` is 1 to 100 and defaults to
100. Any other query key is refused.

**Cursors.** A cursor is opaque text of the form `<generation>.<sequence>`:
16 hex characters, a dot, and a decimal sequence number. Treat it as a token:
store the `nextCursor` you were given and send it back unchanged. Sequence
numbers come from SQLite's `AUTOINCREMENT`, so they only ever grow and are
never reused. The generation is minted once when the journal is created and
stored beside it, so a cursor from one SubSmelt database is never accepted
by another.

**Paging.** Events come oldest first. Each page is read against the head
captured in the same transaction: events appended while you page always land
after the page and are never skipped, and `hasMore` is false only when the
page reached that head. `nextCursor` is the cursor of the last event on the
page (or your `after` when the page is empty), so a client may also
checkpoint at any event's own `cursor`. Replaying a cursor returns the same
events; `head` and `hasMore` describe the journal as it is now. When
`nextCursor` equals `head`, you are caught up.

**Event fields.**

| Field | Meaning |
|---|---|
| `sequence`, `cursor` | Position in the journal, as a number and as the cursor naming it |
| `kind` | `upsert`, `unavailable` or `remove`; see below |
| `videoId` | The video the note belongs to; a mirror keys its index by it |
| `playlistId` | The playlist that owned the row when the event was recorded |
| `notePath` | The note's path relative to the notes folder, with `/` separators; `null` when no file is known |
| `previousNotePath` | For a re-export under a new title, the relative path it replaced; otherwise `null` |
| `title` | The video title as the row had it |
| `reason` | For `unavailable`, why; otherwise `null` |
| `at` | When the event was recorded |

**Kinds.**

- `upsert`: the note at `notePath` was written, written again, or is served
  again. Fetch the body from `GET /api/youtube/notes/:videoId`; it replaces
  whatever you hold for that `videoId`, and if `previousNotePath` is set the
  file at that old path is gone. A detail request that returns 404 means the
  note cannot be served right now (owner unfollowed, root away, file gone):
  keep your copy and wait for the next event or selection change.
- `unavailable`: SubSmelt cannot write or serve the note. Keep what you have
  and mark it stale; a later `upsert` supersedes it. `reason` is one of:
  - `notes_root_missing`, `notes_root_unwritable`: the export is blocked by
    the notes folder; the video waits in SubSmelt until it is fixed.
  - `export_failed`: the export failed for another reason recorded on the row.
  - `note_missing`: the saved file is not in the notes folder although the
    folder is mounted (deleted or moved outside SubSmelt).
  - `note_unreadable`: the saved path is outside the notes folder (the folder
    setting changed after the note was written) or cannot be read.
- `remove`: the note has stayed missing under a mounted notes folder for at
  least a day, so SubSmelt no longer expects it back. What a mirror does with
  its copy is its own policy. A later `upsert` brings the note back.

The same reason for the same video is recorded once, not on every retry; a
`remove` is recorded once. Every write is recorded, even to the same path,
because the body may differ.

**What is journaled.** Every time a note file is renamed into place by an
atomic export, the row's `note_path` and the journal event commit in the same
SQLite transaction, so the feed never names a note the database does not
have. Also journaled: a blocked export (once per reason), a video taken over
by another playlist (its newest event is repeated under the new owner), and
what the reconciliation finds (next section).

**Errors.**

| Status | `code` | When | What to do |
|---|---|---|---|
| 400 | `cursor_malformed` | `after` is not a cursor of this API | Fix the client; do not guess a cursor |
| 400 | — | `limit` outside 1..100, or an unknown query key | Fix the request |
| 410 | `cursor_generation` | The cursor names another journal generation | Start again from an empty `after`; the body carries the current `generation` and `head` |
| 410 | `cursor_ahead` | The sequence is beyond the head: the database was restored from an older backup or the journal was reset | Start again from an empty `after` |

A cursor is never silently moved. A cursor error, 400 or 410, answers
`{ "error", "code", "generation", "head" }`.

#### Bootstrap and migration

On every start, at the cost of one query over the video table, SubSmelt
gives every row that has no journal event yet its first event: an `upsert` for each note written before the journal existed
whose path lies inside the notes folder, `unavailable` / `note_unreadable`
for a saved path outside it, and `unavailable` with the matching reason for
each export the notes folder blocks. Rows without a note and without a block
get nothing. So a new mirror bootstraps from the feed alone:

1. Call `GET /api/youtube/notes/sync-state`; remember `selection` and
   `selectionRevision`.
2. Page `GET /api/youtube/notes/changes?limit=100` from an empty `after`
   until `hasMore` is false, applying every event to an index keyed by
   `videoId` (owner, path, kind, title). Keep events of every playlist, not
   only shared ones, so a later selection needs no second walk.
3. Fetch bodies for notes whose `kind` is `upsert` and whose owner is in
   `selection`.
4. Store `nextCursor`; from then on poll both endpoints.

A mirror that wants only future changes starts from the `head` in sync-state
instead of an empty `after`.

#### Selection changes and reconciliation

Selection is not part of the feed. Turning sharing on or off, following and
unfollowing never add events. On every poll compare `selectionRevision`:

- Unchanged: apply new feed events as above.
- Changed: re-read `selection`. For every note in your index, it is mirrored
  exactly when its owner's `playlistId` is in `selection` and its newest
  kind is `upsert`. Fetch bodies for notes that became shared; retire (or
  keep, by your policy) notes whose owner left the list. An unfollowed
  playlist's notes return 404 from the detail route; a re-followed and
  shared one serves them again without new events, which is why the index
  keeps them.

A playlist taking over a video from an unfollowed one is journaled as an
`upsert` under the new `playlistId`, so ownership moves do arrive through
the feed.

#### Notes changed outside SubSmelt

SubSmelt writes notes; it does not watch them. A note deleted, moved or
edited in Obsidian or by a sync tool is not detected at the moment it
happens. Instead the worker runs a **bounded reconciliation**: every ten
minutes it checks the next 200 saved notes (by video id, wrapping around)
against the notes folder with one `stat` each, and journals what differs:

- a file that is gone becomes `unavailable` / `note_missing`, then `remove`
  once it has stayed gone for 24 hours;
- a file that is back, or a note the journal does not know, becomes an
  `upsert`;
- a row whose path changed without an event becomes an `upsert` with
  `previousNotePath`.

Nothing is checked while the notes folder is missing or empty, so an
unmounted or freshly mounted empty folder never reads as every note deleted.
A note edited in place is **not** detected: its body changes but no event is
recorded until SubSmelt re-exports it. Choose **Run again** on a done
video's row, or call `POST /api/youtube/videos/:videoId/note`, to push a
fresh body through the feed. Run again reuses the media and transcript on
disk and first writes any translation the video is missing.

#### Retention and reset

The journal is never pruned. One event is about 200 bytes; a library of ten
thousand notes with a few re-exports each stays within a few megabytes, and
every cursor ever handed out keeps replaying the same page. If pruning is
added later it will keep the newest event of every video forever and delete
only older, superseded events behind a floor; a cursor below that floor will
be refused with `410` and a new code `cursor_expired`, and a client that
starts again from an empty `after` still receives the complete current state.
The generation changes only if the journal is rebuilt, which no code path
does today; clients must treat `cursor_generation` and `cursor_ahead` the
same way: start again.

#### Security and privacy

- The feed and sync-state carry no note bodies, no host paths and no
  settings: paths are relative to the notes folder, reasons are fixed codes
  rather than error text (the row's own error text can name the folder's
  host path and is not copied), and the folder's health is two booleans.
- They expose what `GET /api/youtube/notes` already exposes (titles, owning
  playlist ids, relative paths) and nothing more; bodies still come only from
  the detail route with its path checks.
- Like the rest of the SubSmelt API they carry no authentication; keep the
  app on a private network as before.
- Nothing is promoted, copied or sent anywhere: the journal is a local table
  the mirror reads.

### Known limits

- Notes of a playlist that has since been unfollowed keep their old folder.
  They are not on the allowlist unless a shared playlist uses that same
  folder name, and the detail route does not serve them until the playlist is
  followed again or another followed playlist takes the video over.
- The allowlist describes folders, not files. A mirror that copies a listed
  folder copies whatever is in it, including files put there by hand. A
  mirror that works from the change feed copies only notes SubSmelt wrote.
- Edits made to a note outside SubSmelt are not reported by the feed; see
  "Notes changed outside SubSmelt".
- Playlists edited by hand in `config.json` bypass the routes but not the
  feed: selection is always read live, so sync-state reflects them on the
  next poll.
