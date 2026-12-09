// What happens between the kill and the next start, and what the person does once the server is up again.
// Each scenario may have:
//   seed     options for seed.mjs
//   disturb  changes the disk or the database while the server is down; may return { away: true }
//   stops    true when the start after the kill must leave the move stopped with its record
//   finishes true when that start must finish the move
//   act      runs against the started server: writers, Finish move, Finish with what is there, Forget this move
//   during   runs while the move's PUT is in flight, against the server the kill point is set on
//   slow     milliseconds each file move takes on the server that moves first, so `during` can act mid-move
//   failName every link and rename of a file whose path holds this text fails with EIO, at every start
//   kills    the kill points per mode, when the matrix's do not fit
// A scenario that cannot be set up at a kill point (no listed file is where it needs one) calls r.na().
import fs from "node:fs";
import path from "node:path";
import { bringVolumeBack, conditions } from "./conditions.mjs";
import { listedFiles, whereIs } from "./observe.mjs";
import { ANCHOR, SERENITI, SERENITY, idOf } from "./seed.mjs";

export { bringVolumeBack };

const PREFERRED = [".fr.srt", ".en.srt", ".m4a"];

/** The first listed file in one of the states, a subtitle in the download folder when there is one. */
function pick(r, states) {
  const found = r.listed.filter((file) => states.includes(whereIs(file)));
  for (const ext of PREFERRED) {
    const file = found.find((candidate) => candidate.tree === "media" && candidate.name.endsWith(ext));
    if (file) return file;
  }
  return found[0] ?? null;
}

/** Leaves the move unable to finish: a folder where an unmoved file would go, else a newer file at a moved one's old path. */
function stopTheMove(r) {
  const unmoved = pick(r, ["old"]);
  if (unmoved) return r.obstruct(unmoved.moved);
  const moved = pick(r, ["new"]);
  if (moved) return r.write(moved.old, `A newer ${moved.name}, written where the records still pointed\n`);
  r.na("no listed file is at one end only");
}

const folderOf = (r, id) => r.value("SELECT json_extract(follow, '$.folder') FROM youtube_playlists WHERE id = ?", id);
const recordOf = (r) => r.get("SELECT phase, error FROM youtube_folder_moves WHERE playlist_id = ?", SERENITY);
const route = (id, rest) => `/api/youtube/playlists/${id}/folder${rest}`;
const said = (res) => `${res.status} ${res.body?.code ?? ""} ${res.body?.error ?? res.error ?? ""}`.trim();

async function finishMove(r, named) {
  const res = await r.finish("Finish move", route(SERENITY, "/finish"));
  r.expect(res.status === 409 && res.body?.code === "move_failed", `Finish move answered ${said(res)}`);
  r.expect(String(res.body?.error).includes(named), `Finish move did not name ${named}: ${said(res)}`);
  r.expect(recordOf(r), "Finish move refused but the move's record is gone");
}

async function finishAsFound(r, after, { stuck = true } = {}) {
  const report = await r.api(route(SERENITY, "/move"));
  r.expect(report.status === 200, `the stopped move's report answered ${said(report)}`);
  if (stuck) r.expect(report.body?.canFinish === false, "the report offers Finish move for a move that cannot finish");
  const res = await r.finish("Finish with what is there", route(SERENITY, "/finish-as-found"), {
    token: report.body?.asFound?.token,
  });
  r.expect(res.status === 200, `Finish with what is there answered ${said(res)}`);
  if (res.status === 200) await after?.();
}

/** Forget this move goes ahead only when no listed file's other end holds anything. */
async function forget(r) {
  const phase = recordOf(r)?.phase;
  const otherEnd = phase === "committed" ? "old" : "moved";
  const elsewhere = r.listed.filter((file) => fs.lstatSync(file[otherEnd], { throwIfNoEntry: false }));
  const folder = folderOf(r, SERENITY);
  const res = await r.api(route(SERENITY, "/move"), "DELETE");
  if (elsewhere.length === 0) {
    r.expect(res.status === 200, `Forget this move was refused with nothing in the other folder: ${said(res)}`);
    r.expect(!recordOf(r), "Forget this move answered 200 and kept the record");
    r.expect(folderOf(r, SERENITY) === folder, "Forget this move changed the playlist's folder");
  } else {
    r.expect(
      res.status === 409 && res.body?.code === "move_unresolved",
      `Forget this move with ${elsewhere.length} listed files in the other folder, such as ${elsewhere[0].name}, answered ${said(res)}`,
    );
    r.expect(recordOf(r), "Forget this move was refused but the record is gone");
  }
}

function changedInPlace(end, then) {
  return {
    stops: true,
    disturb(r) {
      const file = pick(r, [end === "old" ? "old" : "new"]);
      if (!file) return r.na(`no listed file is at its ${end} path only`);
      r.subject = { file, hash: r.change(end === "old" ? file.old : file.moved) };
    },
    async act(r) {
      const { file, hash } = r.subject;
      if (then === "finish") return finishMove(r, path.basename(file.name));
      if (then === "forget") return forget(r);
      await finishAsFound(r, () =>
        r.expect(
          r.hashAt(file.moved) === hash,
          `Finish with what is there did not keep the changed ${file.name} at its new path`,
        ),
      );
    },
  };
}

/** One media file, or every file of one video, removed from both folders. */
function deletedForGood(what, then) {
  return {
    stops: true,
    disturb(r) {
      const id = idOf("s", what === "video" ? 2 : 3);
      const files = r.listed.filter((file) =>
        what === "video"
          ? file.name.includes(`[${id}]`) || file.name.includes(`(${id})`)
          : file.name.endsWith(`[${id}].m4a`),
      );
      if (files.length === 0) return r.na(`the record lists no file of ${id}`);
      for (const file of files) for (const at of [file.old, file.moved]) r.remove(at);
      r.subject = { id };
    },
    async act(r) {
      const { id } = r.subject;
      if (then === "finish") return finishMove(r, id);
      if (then === "forget") return forget(r);
      await finishAsFound(r, () => {
        const row = r.get("SELECT media_path, subtitle_path, note_path FROM youtube_videos WHERE video_id = ?", id);
        const inNew = (stored) => stored?.startsWith(`YouTube/${r.c.target}/`);
        r.expect(
          inNew(row?.media_path) && inNew(row?.subtitle_path),
          `the row of ${id} does not name the new folder: ${JSON.stringify(row)}`,
        );
        r.expect(
          row?.note_path?.startsWith(path.join(r.c.dirs.notes, r.c.target) + path.sep),
          `the note of ${id} does not name the new notes folder: ${row?.note_path}`,
        );
      });
    },
  };
}

const HELD = /is being moved and the move has not finished/;
const jobOf = (r, videoId) => r.value("SELECT id FROM jobs WHERE srt_path LIKE ?", `%[${videoId}].en.srt`);
const jobStatus = (r, id) => r.get("SELECT status, started_at FROM jobs WHERE id = ?", id);

/** Writers on the move's files wait or are refused while it is stopped; the other playlist's keep working. */
const writersWhileStopped = {
  stops: true,
  disturb(r) {
    stopTheMove(r);
    const held = jobOf(r, idOf("s", 2));
    const other = jobOf(r, idOf("a", 2));
    r.sql("UPDATE jobs SET status = 'pending', started_at = NULL WHERE id IN (?, ?)", held, other);
    r.subject = { held, other };
  },
  async act(r) {
    const { held, other } = r.subject;
    const own = { note: idOf("s", 2), edit: jobOf(r, idOf("s", 3)), fix: jobOf(r, idOf("s", 4)) };
    const theirs = { note: idOf("a", 2), edit: jobOf(r, idOf("a", 3)) };
    const before = r.hashesNow();

    const start = await r.api("/api/queue/start", "POST", {});
    r.expect(start.status === 200, `the queue start answered ${said(start)}`);
    const left = await r.until(() => jobStatus(r, other)?.status !== "pending", 5000);
    r.expect(left, `the other playlist's waiting job ${other} never left pending`);
    await r.sleep(500);
    const heldJob = jobStatus(r, held);
    r.expect(
      heldJob?.status === "pending" && heldJob.started_at === null,
      `the move's job ${held} was claimed: ${JSON.stringify(heldJob)}`,
    );
    r.expect(
      jobStatus(r, other)?.status === "skipped",
      `the other playlist's job ${other} is ${jobStatus(r, other)?.status}, not skipped`,
    );

    const note = await r.api(`/api/youtube/videos/${own.note}/note`, "POST");
    // The note route has no code of its own for this refusal; its message is the hold's.
    r.expect(
      note.status === 409 && HELD.test(note.body?.error),
      `the note export of a moving video answered ${said(note)}`,
    );
    const edit = await r.api(`/api/jobs/${own.edit}/cues`, "PUT", { edits: [{ index: 1, text: "Edited by hand" }] });
    r.expect(
      edit.status === 409 && edit.body?.code === "folder_move_pending",
      `the editor on a moving file answered ${said(edit)}`,
    );
    const fix = await r.api(`/api/jobs/${own.fix}/quality-fix`, "POST", { kinds: ["cps"] });
    r.expect(
      fix.status === 409 && fix.body?.code === "folder_move_pending",
      `Fix on a moving file answered ${said(fix)}`,
    );

    const theirNote = r.value("SELECT note_path FROM youtube_videos WHERE video_id = ?", theirs.note);
    const theirOutput = r.value("SELECT output_path FROM jobs WHERE id = ?", theirs.edit);
    const changes = await r.serverWrites([theirNote, theirOutput], async () => {
      const otherNote = await r.api(`/api/youtube/videos/${theirs.note}/note`, "POST");
      r.expect(otherNote.status === 200, `the other playlist's note export answered ${said(otherNote)}`);
      const otherEdit = await r.api(`/api/jobs/${theirs.edit}/cues`, "PUT", {
        edits: [{ index: 1, text: "Edited by hand" }],
      });
      r.expect(otherEdit.status === 200, `the other playlist's editor answered ${said(otherEdit)}`);
    });
    const after = r.hashesNow();
    const touched = [...new Set([...before.keys(), ...after.keys()])].filter(
      (file) => before.get(file) !== after.get(file) && !changes.includes(file),
    );
    r.expect(
      touched.length === 0,
      `writers changed ${touched.length} files during a stopped move, such as ${touched[0]}`,
    );
  },
};

const ANKOR_FOLLOW = "PLankorNewFollow0000000001";

/** A second playlist moves while the first is stuck; nothing may start in the stuck move's folders. */
const twoPlaylistsOneStuck = {
  seed: { third: true },
  stops: true,
  disturb: stopTheMove,
  async act(r) {
    const moved = await r.api(route(SERENITI, ""), "PUT", { folder: "AnKor" });
    r.expect(moved.status === 200, `the move of a playlist in another folder answered ${said(moved)}`);
    const media = path.join(r.c.dirs.media, "YouTube");
    const left = fs.existsSync(path.join(media, "Sereniti")) ? fs.readdirSync(path.join(media, "Sereniti")) : [];
    r.expect(left.length === 0, `the other playlist's move left ${left.length} files in its old folder`);
    r.expect(folderOf(r, SERENITI) === "AnKor", `the other playlist names ${folderOf(r, SERENITI)} after its move`);

    // A follow into the stuck move's folder that no follow names is held for the move.
    const named = new Set(
      r.all("SELECT json_extract(follow, '$.folder') AS folder FROM youtube_playlists").map((row) => row.folder),
    );
    const free = [r.c.target, r.c.source].find((folder) => !named.has(folder)) ?? `${r.c.target}/AnKor`;
    const follow = await r.api("/api/youtube/playlists", "POST", {
      url: ANKOR_FOLLOW,
      title: "AnKor",
      folder: free,
      mode: "manual",
      subtitleTaskIds: [1],
    });
    r.expect(
      follow.status === 409 && follow.body?.code === "folder_reserved",
      `a follow into ${free} answered ${said(follow)}`,
    );
    if (r.c.mode !== "split") return;
    const shared = await r.api(route(ANCHOR, ""), "PUT", { folder: "Anchor" });
    r.expect(
      shared.status === 409 && shared.body?.code === "folder_reserved",
      `the move of the playlist sharing the stuck folder answered ${said(shared)}`,
    );
  },
};

/** A newer file at a moved file's old path and a folder where an unmoved one goes: the move must stop and keep both. */
const freshFileAndObstruction = {
  stops: true,
  disturb(r) {
    const moved = pick(r, ["new"]);
    const unmoved = pick(r, ["old"]);
    if (!moved && !unmoved) return r.na("no listed file is at one end only");
    if (moved) r.write(moved.old, `A newer ${moved.name}, written where the records still pointed\n`);
    if (unmoved) r.obstruct(unmoved.moved);
    r.subject = { moved };
  },
  async act(r) {
    const { moved } = r.subject;
    if (moved) r.expect(fs.existsSync(moved.moved), `the moved original ${moved.name} is gone from its new path`);
  },
};

// With nothing disturbed, the start after any kill must finish the move.
/**
 * The start's dating pass sets each downloaded file's time to its upload time. A stopped move tells its
 * files apart by size and time, so the pass must leave them alone: once the person clears what stopped
 * the move, Finish move must go ahead.
 */
const datingWhileStopped = {
  seed: { undated: true },
  stops: true,
  disturb(r) {
    const media = r.listed.find((file) => file.name.endsWith(".m4a") && whereIs(file) === "old");
    if (!media) return r.na("no listed media file is at its old path only");
    r.obstruct(media.moved);
    r.sql("UPDATE youtube_media_date_waits SET retry_at = '2000-01-01T00:00:00.000Z'");
    r.subject = { media };
  },
  async act(r) {
    const dated = await r.until(() => /Dated \d+ downloaded file/.test(r.log()), 10_000);
    r.expect(dated, "the start's dating pass did not run");
    fs.rmSync(r.subject.media.moved, { recursive: true });
    const res = await r.finish("Finish move", route(SERENITY, "/finish"));
    r.expect(res.status === 200, `Finish move after the obstruction went answered ${said(res)}`);
  },
};

/**
 * The same with a media file under both names at the kill: the dating pass changes the one file both names
 * point at. Finish with what is there is the person's last way out and must still go ahead.
 */
const datingLinkedThenAsFound = {
  seed: { undated: true },
  stops: true,
  kills: { split: ["link:3", "link:9", "link:13", "link:17"] },
  disturb(r) {
    const linked = r.listed.find((file) => file.name.endsWith(".m4a") && whereIs(file) === "linked");
    const unmoved = pick(r, ["old"]);
    if (!linked || !unmoved) return r.na("no listed media file is under both names, or none is at its old path only");
    r.obstruct(unmoved.moved);
    r.sql("UPDATE youtube_media_date_waits SET retry_at = '2000-01-01T00:00:00.000Z'");
    r.subject = { linked, obstruction: unmoved.moved };
  },
  async act(r) {
    const dated = await r.until(() => /Dated \d+ downloaded file/.test(r.log()), 10_000);
    r.expect(dated, "the start's dating pass did not run");
    fs.rmSync(r.subject.obstruction, { recursive: true });
    await finishAsFound(r, undefined, { stuck: false });
  },
};

// Sorts late in the manifest, so the move has moved most files when it reaches this one and must put them back.
const BAD_FILE = `Serenity talk 9 [${idOf("s", 9)}].m4a`;

/** One file fails on every try: the move must put every file back, or stop, and never call itself finished. */
const ioErrorOnOneFile = {
  failName: BAD_FILE,
  kills: {
    // 79 files move forward before the bad one fails, and the same 79 come back: calls 80 to 158.
    split: ["none", "after_intent", "link:40", "unlink:40", "link:100", "unlink:100", "link:150", "unlink:150"],
    "split-nolinks": ["none", "after_intent", "rename:40", "rename:100", "rename:150"],
  },
  async act(r) {
    if (r.put.status !== "dropped")
      r.expect(
        r.put.status === 500 && r.put.body?.code === "move_failed",
        `the move with a failing file answered ${said(r.put)}`,
      );
    const record = recordOf(r);
    if (record) return r.expect(record.error, "the move stopped without a reason");
    r.expect(folderOf(r, SERENITY) === r.c.source, `the move gave up and the playlist names ${folderOf(r, SERENITY)}`);
    const away = r.listed.filter((file) => whereIs(file) !== "old");
    r.expect(
      away.length === 0,
      `the move gave up with ${away.length} listed files not back at their old path, such as ${away[0]?.name}`,
    );
  },
};

/** Another program writes at a moved file's old path while the move runs; with failName, a later file then fails too. */
function writerDuringMove(failName) {
  return {
    slow: 20,
    failName,
    stops: true,
    kills: { split: ["none"], "split-nolinks": ["none"] },
    async during(r, moving) {
      let answered = false;
      moving.then(() => {
        answered = true;
      });
      while (!answered) {
        const row = r.get("SELECT move FROM youtube_folder_moves WHERE playlist_id = ?", SERENITY);
        const moved = row && listedFiles(r.c, row).find((file) => whereIs(file) === "new");
        if (moved) {
          r.write(moved.old, `Written by another program at the old path of ${moved.name} while the move ran\n`);
          r.subject = { moved };
          return;
        }
        await r.sleep(2);
      }
      r.na("the move answered before any file had moved");
    },
    async act(r) {
      r.expect(r.put.status === 500 && r.put.body?.code === "move_failed", `the move answered ${said(r.put)}`);
      r.expect(
        fs.existsSync(r.subject.moved.moved),
        `the moved original ${r.subject.moved.name} is gone from its new path`,
      );
    },
  };
}

/** Finish with what is there is killed part way; the next start and a second Finish with what is there end it. */
function asFoundKilled(kill) {
  const { disturb } = changedInPlace("old", "asFound");
  return {
    stops: true,
    disturb,
    async act(r) {
      const { file, hash } = r.subject;
      if (!(await r.restart(kill))) return r.expect(false, `the start to kill at ${kill} failed`);
      const report = await r.api(route(SERENITY, "/move"));
      const first = await r.finish("Finish with what is there", route(SERENITY, "/finish-as-found"), {
        token: report.body?.asFound?.token,
      });
      if (first.status === 200) return r.na(`Finish with what is there was done before ${kill}`);
      r.expect(
        first.status === "dropped",
        `Finish with what is there, to be killed at ${kill}, answered ${said(first)}`,
      );
      if (!(await r.restart())) return r.expect(false, "the start after the second kill failed");
      if (!recordOf(r)) return;
      await finishAsFound(r, () =>
        r.expect(r.hashAt(file.moved) === hash, `the changed ${file.name} is not at its new path after the second try`),
      );
    },
  };
}

/**
 * A folder of the move loses its permissions while the server is down, as a share does when its export
 * changes. Nothing may be read out of that as "the folder is empty": the move stops and stays stopped,
 * no way out goes ahead, and once the folder can be read again Finish move ends it.
 */
const unreadableFolder = {
  stops: true,
  disturb(r) {
    if (process.getuid?.() === 0) return r.na("the harness runs as root, which no permission stops");
    if (r.listed.length === 0) return r.na("no move was recorded");
    const media = path.join(r.c.dirs.media, "YouTube");
    const dir = [r.c.target, r.c.source].map((name) => path.join(media, name)).find((at) => fs.existsSync(at));
    r.deny(dir);
    r.subject = { shown: `YouTube/${path.basename(dir)}` };
  },
  async act(r) {
    const { shown } = r.subject;
    const report = await r.api(route(SERENITY, "/move"));
    r.expect(
      report.status === 200 && report.body?.blocked?.code === "unreadable" && report.body.blocked.path === shown,
      `the report of a move with ${shown} unreadable says ${JSON.stringify(report.body?.blocked)}`,
    );
    r.expect(
      report.body?.files === null && report.body?.asFound === null && report.body?.forget?.allowed === false,
      `the report counts files it could not read: ${JSON.stringify(report.body?.files)}`,
    );
    for (const [label, rest, method] of [
      ["Finish move", "/finish", "POST"],
      ["Finish with what is there", "/finish-as-found", "POST"],
      ["Forget this move", "/move", "DELETE"],
    ]) {
      const res = await r.finish(label, route(SERENITY, rest), method === "POST" ? {} : undefined, method);
      const refused =
        res.status === 409 &&
        (label === "Forget this move"
          ? res.body?.code === "move_unresolved"
          : res.body?.code === "move_failed" && res.body.failure?.cause?.code === "unreadable");
      r.expect(refused, `${label} with ${shown} unreadable answered ${said(res)}`);
      r.expect(recordOf(r), `${label} with ${shown} unreadable dropped the move's record`);
    }
    r.allow();
    const res = await r.finish("Finish move", route(SERENITY, "/finish"));
    r.expect(res.status === 200, `Finish move, once ${shown} could be read again, answered ${said(res)}`);
  },
};

/** Forget this move is killed as it drops the record; the next start keeps the move, and a second Forget ends it. */
const forgetKilled = {
  stops: true,
  kills: {
    whole: ["after_intent", "after_commit", "before_clear"],
    split: ["after_intent", "after_commit", "before_clear"],
    "split-nolinks": ["after_intent", "before_clear"],
  },
  disturb(r) {
    const file = pick(r, ["old", "new"]);
    if (!file) return r.na("no listed file is at one end only");
    r.subject = { file, hash: r.change(whereIs(file) === "old" ? file.old : file.moved) };
  },
  async act(r) {
    const phase = recordOf(r)?.phase;
    const otherEnd = phase === "committed" ? "old" : "moved";
    if (r.listed.some((file) => fs.lstatSync(file[otherEnd], { throwIfNoEntry: false })))
      return r.na("files of the move are in the folder its records do not name, so it cannot be forgotten");
    const folder = folderOf(r, SERENITY);
    if (!(await r.restart("before_clear"))) return r.expect(false, "the start to kill Forget this move failed");
    const first = await r.api(route(SERENITY, "/move"), "DELETE");
    r.expect(
      first.status === "dropped",
      `Forget this move, to be killed as it drops the record, answered ${said(first)}`,
    );
    if (!(await r.restart())) return r.expect(false, "the start after the kill failed");
    r.expect(recordOf(r)?.phase === phase, "the killed Forget this move changed the move's record");
    r.expect(folderOf(r, SERENITY) === folder, "the killed Forget this move changed the playlist's folder");
    const second = await r.api(route(SERENITY, "/move"), "DELETE");
    r.expect(second.status === 200, `the second Forget this move answered ${said(second)}`);
    r.expect(!recordOf(r), "the second Forget this move answered 200 and kept the record");
    r.expect(folderOf(r, SERENITY) === folder, "Forget this move changed the playlist's folder");
    const { file, hash } = r.subject;
    const at = phase === "committed" ? file.moved : file.old;
    r.expect(r.hashAt(at) === hash, `the changed ${file.name} is not where Forget this move found it`);
  },
};

const old = Object.fromEntries(
  Object.entries(conditions).map(([name, disturb]) => [
    name,
    { disturb: (r) => disturb(r.c), finishes: name === "untouched" },
  ]),
);

export const scenarios = {
  ...old,
  freshFileAndObstruction,
  writersWhileStopped,
  twoPlaylistsOneStuck,
  datingWhileStopped,
  datingLinkedThenAsFound,
  ioErrorOnOneFile,
  unreadableFolder,
  forgetKilled,
  writerDuringMove: writerDuringMove(undefined),
  writerDuringMoveThenIoError: writerDuringMove(BAD_FILE),
  ...Object.fromEntries(
    ["link:1", "unlink:3", "in_tx", "after_commit", "before_clear"].map((kill) => [
      `asFoundKilled-${kill.replace(":", "")}`,
      asFoundKilled(kill),
    ]),
  ),
  ...Object.fromEntries(
    ["old", "new"].flatMap((end) =>
      ["finish", "asFound", "forget"].map((then) => [`changed-${end}-${then}`, changedInPlace(end, then)]),
    ),
  ),
  ...Object.fromEntries(
    ["media", "video"].flatMap((what) =>
      ["finish", "asFound", "forget"].map((then) => [`deleted-${what}-${then}`, deletedForGood(what, then)]),
    ),
  ),
};
