import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

test("a port already in use ends SubSmelt with an error instead of running without a server", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-listen-failure-"));
  const taken = net.createServer();
  await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    taken.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const port = (taken.address() as net.AddressInfo).port;
  fs.mkdirSync(path.join(root, "media"));

  const child = spawnSync(process.execPath, ["--import", "tsx", "src/server/index.ts"], {
    env: {
      ...process.env,
      DATA_DIR: path.join(root, "data"),
      CONFIG_DIR: path.join(root, "config"),
      MEDIA_DIR: path.join(root, "media"),
      CONVERT_BATCH_DIR: path.join(root, "batches"),
      HOST: "127.0.0.1",
      PORT: String(port),
    },
    encoding: "utf8",
    timeout: 20_000,
    killSignal: "SIGKILL",
  });

  assert.equal(child.status, 1, child.stdout + child.stderr);
  assert.match(child.stderr, new RegExp(`could not listen on 127\\.0\\.0\\.1:${port}: .*EADDRINUSE`));
  assert.doesNotMatch(child.stdout + child.stderr, /SubSmelt started/);
});
