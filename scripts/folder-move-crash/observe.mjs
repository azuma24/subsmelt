// What the harness reads from a run's folders and database: the content hash of every file, a snapshot
// to compare across starts, the stored paths that name no file, and where each file a move lists is now.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");

/** The folders whose files a move must never lose: the media folder, the notes folder, the correction backups. */
export const rootsOf = (dirs) => ({
  media: dirs.media,
  notes: dirs.notes,
  originals: path.join(dirs.data, "corrections-originals"),
});

const filesBelow = (dir) =>
  fs.existsSync(dir)
    ? fs
        .readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name))
        .sort()
    : [];

/** Every file below the roots by its full path, with the sha256 of its content. */
export function hashes(dirs) {
  const found = new Map();
  for (const dir of Object.values(rootsOf(dirs)))
    for (const file of filesBelow(dir)) found.set(file, sha(fs.readFileSync(file)));
  return found;
}

/** How many files hold each content. */
export function countsOf(byPath) {
  const counts = new Map();
  for (const hash of byPath.values()) counts.set(hash, (counts.get(hash) ?? 0) + 1);
  return counts;
}

/** Every file by tree and name, wherever it is: a file the app deleted is missing from the next one. */
export function inventory(dirs) {
  const trees = { ...rootsOf(dirs), media: path.join(dirs.media, "YouTube") };
  return Object.entries(trees)
    .flatMap(([tree, dir]) => filesBelow(dir).map((file) => `${tree}:${path.basename(file)}`))
    .sort();
}

export function snapshot(c) {
  const db = new c.Database(c.dbFile, { readonly: true });
  try {
    const all = (sql) => db.prepare(sql).all();
    const config = JSON.parse(fs.readFileSync(path.join(c.dirs.config, "config.json"), "utf8"));
    return {
      move: all(
        "SELECT playlist_id, source, target, move, phase, error FROM youtube_folder_moves ORDER BY playlist_id",
      ),
      playlists: all("SELECT id, json_extract(follow, '$.folder') AS folder FROM youtube_playlists ORDER BY id"),
      videos: all(
        "SELECT video_id, playlist_id, status, media_path, subtitle_path, note_path FROM youtube_videos ORDER BY video_id",
      ),
      jobs: all("SELECT id, status, srt_path, output_path, video_path, output_claim FROM jobs ORDER BY id"),
      usage: all("SELECT DISTINCT src FROM llm_usage ORDER BY src"),
      settings: all("SELECT path, automation FROM folder_settings ORDER BY path"),
      baseline: all("SELECT folder, path_key FROM folder_baseline ORDER BY folder, path_key"),
      scopes: JSON.parse(config.settings?.correction_rule_sets ?? "[]").flatMap((set) => set.paths),
      disk: [...hashes(c.dirs)].map(([file, hash]) => `${path.relative(c.root, file)} ${hash}`),
    };
  } finally {
    db.close();
  }
}

/** Stored paths that name no file on disk, each with the playlist whose row or job names it. */
export function dangling(c, state) {
  const gone = [];
  for (const video of state.videos) {
    for (const column of ["media_path", "subtitle_path"])
      if (video[column] && !fs.existsSync(path.join(c.dirs.media, video[column])))
        gone.push({ what: `${video.video_id}.${column}`, file: path.join(c.dirs.media, video[column]), video });
    if (video.note_path && !fs.existsSync(video.note_path))
      gone.push({ what: `${video.video_id}.note_path`, file: video.note_path, video });
  }
  const owner = (file) => state.videos.find((video) => file.includes(`[${video.video_id}]`)) ?? null;
  for (const job of state.jobs) {
    if (!fs.existsSync(job.srt_path))
      gone.push({ what: `job ${job.id} srt_path`, file: job.srt_path, video: owner(job.srt_path) });
    if (job.status === "done" && !fs.existsSync(job.output_path))
      gone.push({ what: `job ${job.id} output_path`, file: job.output_path, video: owner(job.srt_path) });
  }
  return gone;
}

/** The files a move's record lists, each with its path at both ends and the size it had when listed. */
export function listedFiles(c, row) {
  if (!row) return [];
  const record = JSON.parse(row.move);
  const folders = { media: record.media, notes: record.notes, originals: record.media };
  const roots = rootsOf(c.dirs);
  const at = (tree, folder, name) => path.join(roots[tree], ...folder.split("/"), ...name.split("/"));
  return Object.entries(record.files).flatMap(([tree, files]) =>
    files.map(([name, size]) => ({
      tree,
      name,
      size,
      old: at(tree, folders[tree].from, name),
      moved: at(tree, folders[tree].to, name),
    })),
  );
}

const statOf = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

/** Where a listed file is now: old, new, linked (one file under both names), both (two files), or missing. */
export function whereIs(file) {
  const [atOld, atNew] = [statOf(file.old), statOf(file.moved)];
  if (atOld && atNew) return atOld.isFile() && atOld.ino === atNew.ino && atOld.dev === atNew.dev ? "linked" : "both";
  return atOld ? "old" : atNew ? "new" : "missing";
}
