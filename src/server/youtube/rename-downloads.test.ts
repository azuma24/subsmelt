import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  db,
  follow,
  jobRow,
  listing,
  MEDIA,
  ORIGINALS,
  SERENITY,
  store,
  videoRow,
} from "./folder-move/folder-move.fixtures.js";

const { renameLegacyDownloads } = await import("./rename-downloads.js");
const { caseKey } = await import("../media-paths.js");

const DIR = path.join(MEDIA, "YouTube", "Serenity");
const usageSources = () => db.prepare("SELECT src FROM llm_usage ORDER BY src").pluck().all() as string[];

test("a download named with its id takes its title alone, with every file beside it and every record naming them", async () => {
  const [seeded] = follow(SERENITY, "Serenity", ["vid00000001"]);
  fs.writeFileSync(
    path.join(DIR, "Talk vid00000001 [vid00000001].info.json"),
    JSON.stringify({ id: "vid00000001", title: "Serenity: Remote | KVM now native" }),
  );

  assert.equal(await renameLegacyDownloads(store), 1);

  const stem = "Serenity - Remote - KVM now native";
  assert.deepEqual(listing(DIR), [`${stem}.en.srt`, `${stem}.fr.srt`, `${stem}.info.json`, `${stem}.m4a`]);
  assert.deepEqual(videoRow("vid00000001"), {
    media_path: `YouTube/Serenity/${stem}.m4a`,
    subtitle_path: `YouTube/Serenity/${stem}.en.srt`,
    note_path: videoRow("vid00000001").note_path,
  });
  const translation = path.join(DIR, `${stem}.fr.srt`);
  assert.deepEqual(jobRow(seeded!.jobId), {
    srt_path: path.join(DIR, `${stem}.en.srt`),
    output_path: translation,
    video_path: path.join(DIR, `${stem}.m4a`),
    output_claim: caseKey(translation),
  });
  assert.deepEqual(usageSources(), [path.join(DIR, `${stem}.en.srt`)]);
  assert.equal(await renameLegacyDownloads(store), 0, "a second start renames nothing");
  assert.equal(db.prepare("SELECT COUNT(*) FROM youtube_download_renames").pluck().get(), 0);
});

test("two videos with the same title in one folder are told apart by a number", async () => {
  follow(SERENITY, "Serenity", ["vid00000001", "vid00000002"]);
  db.prepare("UPDATE youtube_videos SET title = 'Weekly update'").run();

  assert.equal(await renameLegacyDownloads(store), 2);

  const media = listing(DIR)!.filter((name) => name.endsWith(".m4a"));
  assert.deepEqual(media, ["Weekly update (2).m4a", "Weekly update.m4a"]);
  const rows = ["vid00000001", "vid00000002"].map((id) => path.basename(videoRow(id).media_path));
  assert.deepEqual(rows.sort(), media.sort(), "each row names its own file");
});

test("a rename stopped part-way is finished at the next start", async () => {
  const [seeded] = follow(SERENITY, "Serenity", ["vid00000001"]);
  const old = (suffix: string) => path.join(DIR, `Talk vid00000001 [vid00000001]${suffix}`);
  const now = (suffix: string) => path.join(DIR, `Talk vid00000001${suffix}`);
  fs.writeFileSync(old(".info.json"), JSON.stringify({ id: "vid00000001", title: "Talk vid00000001" }));
  fs.renameSync(old(".info.json"), now(".info.json"));
  fs.renameSync(old(".en.srt"), now(".en.srt"));

  assert.equal(await renameLegacyDownloads(store), 1);

  assert.deepEqual(listing(DIR), [
    "Talk vid00000001.en.srt",
    "Talk vid00000001.fr.srt",
    "Talk vid00000001.info.json",
    "Talk vid00000001.m4a",
  ]);
  assert.equal(videoRow("vid00000001").media_path, "YouTube/Serenity/Talk vid00000001.m4a");
  assert.equal(jobRow(seeded!.jobId).srt_path, now(".en.srt"));
});

test("translated titles, a kept correction original and the folder's list of old files follow the rename", async () => {
  follow(SERENITY, "Serenity", ["vid00000001"]);
  const oldStem = "Talk vid00000001 [vid00000001]";
  fs.writeFileSync(
    path.join(DIR, ".subsmelt_titles.json"),
    JSON.stringify({ version: 1, titles: { [oldStem]: { fr: "Conférence" } } }),
  );
  const original = path.join(ORIGINALS, "YouTube", "Serenity", `${oldStem}.en.srt`);
  fs.mkdirSync(path.dirname(original), { recursive: true });
  fs.writeFileSync(original, "original");
  db.prepare(
    "INSERT INTO folder_settings (path, automation, new_only_since, source_kind, no_subtitle, without_video) VALUES ('YouTube/Serenity', 'new_only', ?, 'inherit', 'inherit', 'inherit')",
  ).run("2026-12-01T00:00:00.000Z");
  db.prepare("INSERT INTO folder_baseline (folder, path_key) VALUES ('YouTube/Serenity', ?)").run(
    caseKey(`YouTube/Serenity/${oldStem}.m4a`),
  );

  await renameLegacyDownloads(store);

  const titles = JSON.parse(fs.readFileSync(path.join(DIR, ".subsmelt_titles.json"), "utf8"));
  assert.deepEqual(titles.titles, { "Talk vid00000001": { fr: "Conférence" } });
  assert.ok(fs.existsSync(path.join(ORIGINALS, "YouTube", "Serenity", "Talk vid00000001.en.srt")));
  assert.deepEqual(db.prepare("SELECT path_key FROM folder_baseline").pluck().all(), [
    caseKey("YouTube/Serenity/Talk vid00000001.m4a"),
  ]);
  db.prepare("DELETE FROM folder_settings").run();
});

test("a download whose title another file already has beside it is numbered, and that file is left alone", async () => {
  const [seeded] = follow(SERENITY, "Serenity", ["vid00000001"]);
  fs.writeFileSync(path.join(DIR, "Talk vid00000001.en.srt"), "someone else's");

  await renameLegacyDownloads(store);

  assert.equal(fs.readFileSync(path.join(DIR, "Talk vid00000001.en.srt"), "utf8"), "someone else's");
  assert.equal(videoRow("vid00000001").media_path, "YouTube/Serenity/Talk vid00000001 (2).m4a");
  assert.equal(jobRow(seeded!.jobId).srt_path, path.join(DIR, "Talk vid00000001 (2).en.srt"));
});

test("a video whose transcription is queued keeps its name until a later start", async () => {
  const [seeded] = follow(SERENITY, "Serenity", ["vid00000001"]);
  const before = listing(DIR);

  assert.equal(await renameLegacyDownloads(store, { transcribeInputs: () => [seeded!.media] }), 0);

  assert.deepEqual(listing(DIR), before);
  assert.equal(path.join(MEDIA, videoRow("vid00000001").media_path), seeded!.media);
  assert.equal(await renameLegacyDownloads(store), 1, "renamed once the work is done");
});

test("a rename that stopped after its files moved finishes under the name it wrote down, not a numbered one", async () => {
  const [seeded] = follow(SERENITY, "Serenity", ["vid00000001"]);
  const oldStem = "Talk vid00000001 [vid00000001]";
  // What a stop leaves: the rename written down, the files moved, no record rewritten. The info JSON names no id.
  db.prepare(
    "INSERT INTO youtube_download_renames (video_id, dir, old_stem, new_stem, media_name) VALUES (?, ?, ?, ?, ?)",
  ).run("vid00000001", DIR, oldStem, "Talk vid00000001", `${oldStem}.m4a`);
  for (const name of listing(DIR)!)
    fs.renameSync(path.join(DIR, name), path.join(DIR, name.replace(oldStem, "Talk vid00000001")));

  assert.equal(await renameLegacyDownloads(store), 1);

  assert.equal(videoRow("vid00000001").media_path, "YouTube/Serenity/Talk vid00000001.m4a");
  assert.equal(jobRow(seeded!.jobId).srt_path, path.join(DIR, "Talk vid00000001.en.srt"));
  assert.equal(db.prepare("SELECT COUNT(*) FROM youtube_download_renames").pluck().get(), 0, "struck once done");
});
