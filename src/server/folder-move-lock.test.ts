import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-move-lock-"));
process.env.CONFIG_DIR = path.join(root, "config");
process.env.DATA_DIR = path.join(root, "data");
process.env.MEDIA_DIR = path.join(root, "media");
after(() => fs.rmSync(root, { recursive: true, force: true }));

// Nothing of the folder move is loaded here but the lock, as in a writer that asks it and knows no more.
const { assertNotHeld, folderMoveHolding, HeldByFolderMove } = await import("./folder-move-lock.js");
const db = (await import("./db.js")).default;

test("a writer that loads only the lock is still told of a move recorded before it started", () => {
  db.prepare(
    `INSERT INTO youtube_folder_moves (playlist_id, source, target, move, phase, started_at)
     VALUES ('PLserenity000001', 'Latest', 'Serenity', '{}', 'moving', '2026-12-09T10:00:00.000Z')`,
  ).run();
  const held = path.join(root, "media", "YouTube", "Latest", "Tide talk [serenity001].fr.srt");

  assert.equal(folderMoveHolding(held)?.playlistId, "PLserenity000001");
  assert.throws(() => assertNotHeld(held), HeldByFolderMove);
  assert.equal(folderMoveHolding(path.join(root, "media", "Films", "Tide.fr.srt")), null);

  db.prepare("DELETE FROM youtube_folder_moves").run();
  assert.equal(folderMoveHolding(held), null);
});
