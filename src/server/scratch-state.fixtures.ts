// A test file imports this first when its imports open the database or the settings: db.ts, config.ts and logger.ts
// read DATA_DIR and CONFIG_DIR once, at import, and fall back to the checkout's own ./data and ./config. Test files
// run at the same time, so each gets its own folder.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-test-state-"));
process.env.DATA_DIR = path.join(scratch, "data");
process.env.CONFIG_DIR = path.join(scratch, "config");
process.on("exit", () => fs.rmSync(scratch, { recursive: true, force: true }));
