// Global setup for `npm test`: fails the run when a test created or changed the checkout's own ./data or ./config,
// the folders the app and the dev server keep their state in. Each test file keeps its state in a scratch folder
// instead (src/server/scratch-state.fixtures.ts).
import fs from "node:fs";
import path from "node:path";

const STATE_FOLDERS = ["data", "config"];

function snapshot() {
  const entries = new Map();
  for (const folder of STATE_FOLDERS) {
    const root = path.resolve(folder);
    if (!fs.existsSync(root)) continue;
    for (const name of [".", ...fs.readdirSync(root, { recursive: true })]) {
      const stat = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
      if (stat) entries.set(path.join(folder, name), `${stat.size}:${stat.mtimeMs}`);
    }
  }
  return entries;
}

let before = new Map();

export function globalSetup() {
  before = snapshot();
}

export function globalTeardown() {
  const after = snapshot();
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
    (entry) => before.get(entry) !== after.get(entry),
  );
  if (changed.length === 0) return;
  // The runner fails the run on a throw here but does not print the error.
  console.error(
    `\nThe tests changed the checkout's own state: ${changed.join(", ")}.\nA test file whose imports open the ` +
      "database or the settings must import ./scratch-state.fixtures.js first, or set DATA_DIR and CONFIG_DIR before " +
      "it imports them.",
  );
  process.exitCode = 1;
}
