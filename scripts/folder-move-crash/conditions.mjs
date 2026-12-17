// What happens to the disk between the kill and the next start. Each takes the run's context and may
// return { away: true } when the volume must come back before the last start.
import fs from "node:fs";
import path from "node:path";

const oldDir = (c) => path.join(c.dirs.media, "YouTube", c.source);
const newDir = (c) => path.join(c.dirs.media, "YouTube", c.target);
const ARRIVED = "Serenity talk 900 [s0000000900]";

export const conditions = {
  untouched() {},
  oldRecreatedEmpty(c) {
    fs.mkdirSync(oldDir(c), { recursive: true });
  },
  oldRecreatedWithStray(c) {
    fs.mkdirSync(oldDir(c), { recursive: true });
    fs.writeFileSync(path.join(oldDir(c), "stray.txt"), "made by another program");
  },
  oldRecreatedWithNewDownload(c) {
    fs.mkdirSync(oldDir(c), { recursive: true });
    for (const ext of [".m4a", ".info.json", ".en.srt"]) fs.writeFileSync(path.join(oldDir(c), ARRIVED + ext), "new");
    const db = new c.Database(c.dbFile);
    db.prepare(
      `INSERT INTO youtube_videos (video_id, playlist_id, title, channel, duration_s, published_at, status, media_path, subtitle_path, note_path, created_at, updated_at)
       VALUES ('s0000000900', ?, 'Serenity talk 900', 'Serenity', 60, '2026-11-20', 'done', ?, ?, NULL, '2026-12-01', '2026-12-01')`,
    ).run(c.playlist, `YouTube/${c.source}/${ARRIVED}.m4a`, `YouTube/${c.source}/${ARRIVED}.en.srt`);
    db.close();
  },
  newFolderDeleted(c) {
    fs.rmSync(newDir(c), { recursive: true, force: true });
  },
  someMovedFilesDeleted(c) {
    // Three of the follow's files, from the new folder when any is there, else from the old one.
    const own = (dir) =>
      fs.existsSync(dir)
        ? fs
            .readdirSync(dir)
            .filter((name) => name.includes("[s"))
            .map((name) => path.join(dir, name))
        : [];
    const files = own(newDir(c)).length > 0 ? own(newDir(c)) : own(oldDir(c));
    for (const file of files.slice(0, 3)) fs.rmSync(file);
  },
  targetHoldsAnotherFollow(c) {
    fs.mkdirSync(newDir(c), { recursive: true });
    for (const ext of [".m4a", ".en.srt"])
      fs.writeFileSync(path.join(newDir(c), `Other talk 1 [c0000000001]${ext}`), "other");
  },
  volumeAwayThenBack(c) {
    fs.renameSync(c.dirs.media, `${c.dirs.media}.away`);
    fs.mkdirSync(c.dirs.media);
    return { away: true };
  },
};

export function bringVolumeBack(c) {
  fs.rmSync(c.dirs.media, { recursive: true });
  fs.renameSync(`${c.dirs.media}.away`, c.dirs.media);
}
