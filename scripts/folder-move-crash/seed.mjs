// Fills a fresh SubSmelt with two follows called Latest, their files, notes, jobs and Library settings.
import fs from "node:fs";
import path from "node:path";

export const SERENITY = "PLserenityLatest0000000001";
export const ANCHOR = "PLanchorLatest000000000001";
/** A third follow, in a folder of its own, for runs that move a second playlist while the first is stuck. */
export const SERENITI = "PLserenitiOther00000000001";
export const SERENITI_FOLDER = "Sereniti";
const T0 = "2026-12-01T10:00:00.000Z";
const srt = (text) => `1\n00:00:01,000 --> 00:00:03,000\n${text}\n`;
export const idOf = (prefix, i) => `${prefix}${String(i).padStart(11 - prefix.length, "0")}`;

export function writeConfig(c) {
  const scopes = [`YouTube/${c.source}`, `YouTube/${c.source} Extra`];
  const rules = [{ id: "c1", name: "fix", enabled: true, paths: scopes, rules: [{ find: "teh", replace: "the" }] }];
  const task = {
    id: 1,
    source_lang: "Automatic",
    target_lang: "French",
    lang_code: "fr",
    output_pattern: "{{name}}.fr.srt",
    enabled: 1,
    prompt_override: "",
    created_at: T0,
  };
  const settings = {
    auto_scan_interval: "0",
    transcription_enabled: "0",
    gpu_shared: "0",
    correction_rule_sets: JSON.stringify(rules),
  };
  fs.writeFileSync(
    path.join(c.dirs.config, "config.json"),
    JSON.stringify({ settings, tasks: [task], _next_task_id: 2 }),
  );
  const listing = {
    id: SERENITY,
    title: "Latest",
    channel: "Serenity",
    availability: "public",
    playlist_count: 0,
    entries: [],
  };
  fs.writeFileSync(c.listingFile, JSON.stringify(listing));
  fs.writeFileSync(
    c.mountinfo,
    `1 0 0:1 / / rw - overlay overlay rw\n2 1 0:2 / ${c.dirs.media} rw - ext4 /dev/sda1 rw\n3 1 0:3 / ${c.dirs.notes} rw - ext4 /dev/sda2 rw\n`,
  );
}

function seedFollow(c, db, playlistId, owner, folder, count, prefix) {
  const dir = path.join(c.dirs.media, "YouTube", folder);
  const noteDir = path.join(c.dirs.notes, folder);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(noteDir, { recursive: true });
  const video = db.prepare(
    `INSERT INTO youtube_videos (video_id, playlist_id, title, channel, duration_s, published_at, status, media_path, subtitle_path, note_path, subtitle_plan, transcript_source, created_at, updated_at)
     VALUES (?, ?, ?, ?, 60, '2026-11-20', 'done', ?, ?, ?, ?, 'youtube_captions', ?, ?)`,
  );
  const item = db.prepare(
    "INSERT INTO youtube_playlist_items (playlist_id, video_id, position, first_seen_at) VALUES (?, ?, ?, ?)",
  );
  const job = db.prepare(
    "INSERT INTO jobs (task_id, srt_path, output_path, video_path, status, output_claim, total_cues, completed_cues) VALUES (1, ?, ?, ?, ?, ?, 1, ?)",
  );
  const usage = db.prepare(
    "INSERT INTO llm_usage (ts, job_id, src, srt_name, kind, connection_id, connection_label, provider, model, input_tokens, output_tokens) VALUES (?, NULL, ?, ?, 'translate', 'c', 'c', 'p', 'm', 1, 1)",
  );
  db.transaction(() => {
    for (let i = 1; i <= count; i++) {
      const id = idOf(prefix, i);
      const title = `${owner} talk ${i}`;
      const stem = `${title} [${id}]`;
      const pending = i === count;
      fs.writeFileSync(path.join(dir, `${stem}.m4a`), `audio of ${title}`);
      fs.writeFileSync(
        path.join(dir, `${stem}.info.json`),
        JSON.stringify({ id, title, channel: owner, duration: 60, upload_date: "20261120", language: "en" }),
      );
      // Every file's content is its own, so a content hash names one file.
      fs.writeFileSync(path.join(dir, `${stem}.en.srt`), srt(`Hello from ${title}.`));
      if (!pending) fs.writeFileSync(path.join(dir, `${stem}.fr.srt`), srt(`Bonjour de ${title}.`));
      const note = path.join(noteDir, `${title} (${id}).md`);
      fs.writeFileSync(note, `# ${title}\n`);
      const plan = JSON.stringify({ spoken: "en", routes: [{ taskId: 1, kind: "translate" }] });
      video.run(
        id,
        playlistId,
        title,
        owner,
        `YouTube/${folder}/${stem}.m4a`,
        `YouTube/${folder}/${stem}.en.srt`,
        note,
        plan,
        T0,
        T0,
      );
      item.run(playlistId, id, i, T0);
      const out = path.join(dir, `${stem}.fr.srt`);
      job.run(
        path.join(dir, `${stem}.en.srt`),
        out,
        path.join(dir, `${stem}.m4a`),
        pending ? "error" : "done",
        path.join(dir, path.basename(out).toLowerCase()),
        pending ? 0 : 1,
      );
      if (i <= 3) usage.run(T0, path.join(dir, `${stem}.en.srt`), `${stem}.en.srt`);
    }
  })();
  return dir;
}

/** The second follow shares the first one's folder when the move is to be a shared-folder one. */
export function seed(c, videos, { third = false, undated = false } = {}) {
  const db = new c.Database(c.dbFile);
  const otherFolder = c.mode === "split" ? c.source : `${c.source} Extra`;
  const follow = JSON.parse(db.prepare("SELECT follow FROM youtube_playlists WHERE id = ?").pluck().get(SERENITY));
  db.prepare("INSERT INTO youtube_playlists (id, title, position, follow) VALUES (?, 'Latest', 1, ?)").run(
    ANCHOR,
    JSON.stringify({ ...follow, folder: otherFolder }),
  );
  db.prepare("INSERT INTO youtube_playlist_tasks (playlist_id, task_id, position) VALUES (?, 1, 0)").run(ANCHOR);
  const dir = seedFollow(c, db, SERENITY, "Serenity", c.source, videos, "s");
  seedFollow(c, db, ANCHOR, "Anchor", otherFolder, Math.max(5, Math.round(videos / 3)), "a");
  if (third) {
    db.prepare("INSERT INTO youtube_playlists (id, title, position, follow) VALUES (?, 'Sereniti talks', 2, ?)").run(
      SERENITI,
      JSON.stringify({ ...follow, folder: SERENITI_FOLDER }),
    );
    db.prepare("INSERT INTO youtube_playlist_tasks (playlist_id, task_id, position) VALUES (?, 1, 0)").run(SERENITI);
    seedFollow(c, db, SERENITI, "Sereniti", SERENITI_FOLDER, 4, "t");
  }
  // Files in the folder that no video owns.
  fs.writeFileSync(path.join(dir, "cookies.txt"), "cookies of the Serenity folder");
  fs.writeFileSync(path.join(dir, "my own notes.txt"), "my own notes");
  fs.writeFileSync(path.join(dir, `Serenity talk 1 [${idOf("s", 1)}].webp`), "thumb");
  const settings =
    "INSERT INTO folder_settings (path, automation, new_only_since, source_kind, other_languages, no_subtitle, without_video) VALUES (?, ?, ?, 'inherit', 0, 'inherit', 'inherit')";
  db.prepare(settings).run(`YouTube/${c.source}`, "new_only", T0);
  db.prepare("INSERT INTO folder_baseline (folder, path_key) VALUES (?, ?)").run(
    `YouTube/${c.source}`,
    `YouTube/${c.source}/serenity talk 1 [${idOf("s", 1)}].m4a`,
  );
  db.prepare("INSERT INTO folder_tasks (folder, task_id) VALUES (?, 1)").run(`YouTube/${c.source}`);
  if (c.mode !== "split") db.prepare(settings).run(`YouTube/${otherFolder}`, "manual", null);
  // Media the start's dating pass leaves for later, as it does when its time runs out on a large library.
  if (undated)
    db.prepare(
      "INSERT INTO youtube_media_date_waits (video_id, retry_at) SELECT video_id, '2999-01-01T00:00:00.000Z' FROM youtube_videos WHERE playlist_id = ?",
    ).run(SERENITY);
  db.close();
  const originals = path.join(c.dirs.data, "corrections-originals", "YouTube", c.source);
  fs.mkdirSync(originals, { recursive: true });
  fs.writeFileSync(path.join(originals, `Serenity talk 1 [${idOf("s", 1)}].en.srt`), srt("teh original"));
}
