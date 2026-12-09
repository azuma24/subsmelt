// Loaded into the server with --require. Ends the process with SIGKILL at the point KILL_AT names,
// so the harness sees exactly what a power cut or an OOM kill there leaves behind.
//   KILL_AT=after_intent   the move's record is written, no file has moved
//   KILL_AT=link:<n>       the n-th link has returned: that file has its old and its new name
//   KILL_AT=unlink:<n>     the n-th unlink has returned: that file has its new name only
//   KILL_AT=rename:<n>     the n-th rename has returned: a whole folder, or a file on a disk without links
//   KILL_AT=in_tx          every file has moved; the transaction that rewrites the records is open
//   KILL_AT=after_commit   the records name the new folder; the correction scopes do not yet
//   KILL_AT=before_clear   everything is done but the removal of the move's record
// Only calls on paths below the media, notes and data folders count.
// FILE_MOVE_DELAY_MS=<ms>  waits that long before each link and each rename: the time one file move takes
//                          on a slow disk, once per file whichever call moves it.
// NO_LINKS=1               link fails with ENOTSUP, as on a disk without second names, so files move by rename.
// FAIL_NAME=<text>         every link and rename of a path containing the text fails with EIO, as a bad
//                          sector or a lost permission would make it fail on every try.
// FS_OPS_LOG=<file>        appends "<call> <n> <path>" for every counted call.
const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");

const at = process.env.KILL_AT ?? "";
const die = () => process.kill(process.pid, "SIGKILL");

const probe = new Database(":memory:");
const statement = Object.getPrototypeOf(probe.prepare("SELECT 1"));
probe.close();
let committing = false;
const run = statement.run;
statement.run = function (...args) {
  const sql = this.source;
  if (at === "before_clear" && sql.startsWith("DELETE FROM youtube_folder_moves")) die();
  const commits = sql.startsWith("UPDATE youtube_folder_moves SET phase = 'committed'");
  if (at === "in_tx" && commits) die();
  const result = run.apply(this, args);
  if (commits) committing = true;
  if (at === "after_intent" && sql.includes("INSERT INTO youtube_folder_moves")) die();
  return result;
};

const transaction = Database.prototype.transaction;
Database.prototype.transaction = function (work) {
  const wrapped = transaction.call(this, work);
  return function (...args) {
    const result = wrapped.apply(this, args);
    if (at === "after_commit" && committing) die();
    committing = false;
    return result;
  };
};

const [killCall, killNth] = /^(link|unlink|rename):(\d+)$/.exec(at)?.slice(1) ?? [];
const delayMs = Number(process.env.FILE_MOVE_DELAY_MS ?? 0);
const opsLog = process.env.FS_OPS_LOG;
const roots = [process.env.MEDIA_DIR, process.env.NOTES_DIR, process.env.DATA_DIR].map((dir) => path.resolve(dir));
const counted = { link: 0, unlink: 0, rename: 0 };
const below = (file) => roots.some((dir) => path.resolve(String(file)).startsWith(dir + path.sep));

const failName = process.env.FAIL_NAME;

function wrap(call, real, { moves, refuse }) {
  return async function (file, ...rest) {
    if (!below(file)) return real.call(this, file, ...rest);
    if (refuse)
      throw Object.assign(new Error(`ENOTSUP: operation not supported, ${call} '${file}'`), { code: "ENOTSUP" });
    if (moves && failName && String(file).includes(failName))
      throw Object.assign(new Error(`EIO: i/o error, ${call} '${file}'`), { code: "EIO" });
    if (moves && delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const result = await real.call(this, file, ...rest);
    const nth = ++counted[call];
    if (opsLog) fs.appendFileSync(opsLog, `${call} ${nth} ${file}\n`);
    if (call === killCall && nth === Number(killNth)) die();
    return result;
  };
}

fs.promises.link = wrap("link", fs.promises.link, { moves: true, refuse: process.env.NO_LINKS === "1" });
fs.promises.unlink = wrap("unlink", fs.promises.unlink, { moves: false, refuse: false });
fs.promises.rename = wrap("rename", fs.promises.rename, { moves: true, refuse: false });
