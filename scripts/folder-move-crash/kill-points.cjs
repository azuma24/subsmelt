// Loaded into the server with --require. Ends the process with SIGKILL at the point KILL_AT names,
// so the harness sees exactly what a power cut or an OOM kill there leaves behind.
//   KILL_AT=after_intent   the move's record is written, no file has moved
//   KILL_AT=renames:<n>    the n-th rename of a file or folder of the move has returned
//   KILL_AT=in_tx          every file has moved; the transaction that rewrites the records is open
//   KILL_AT=after_commit   the records name the new folder; the correction scopes do not yet
//   KILL_AT=before_clear   everything is done but the removal of the move's record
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

const renamesBeforeKill = at.startsWith("renames:") ? Number(at.slice("renames:".length)) : 0;
const moved = [process.env.MEDIA_DIR, process.env.NOTES_DIR, process.env.DATA_DIR].map((dir) => path.resolve(dir));
let renames = 0;
const rename = fs.promises.rename;
fs.promises.rename = async function (from, to) {
  await rename.call(this, from, to);
  if (moved.some((dir) => path.resolve(String(from)).startsWith(dir + path.sep)) && ++renames === renamesBeforeKill)
    die();
};
