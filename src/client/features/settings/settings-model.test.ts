import * as assert from "node:assert/strict";
import { test } from "node:test";

import { getBool, type ClientSettings } from "./settings-model";

test("getBool reads string-booleans and real booleans", () => {
  assert.equal(getBool({ refine_pass: "1" }, "refine_pass"), true);
  assert.equal(getBool({ refine_pass: "0" }, "refine_pass"), false);
  assert.equal(getBool({ _watcher_running: true }, "_watcher_running"), true);
  assert.equal(getBool({ _watcher_running: false }, "_watcher_running"), false);
  assert.equal(getBool({}, "refine_pass"), false);
  assert.equal(getBool({}, "refine_pass", true), true);
  // arbitrary string that isn't "1" → false. The cast is the point: the server
  // can hand back any string, and getBool must not treat it as true.
  assert.equal(getBool({ refine_pass: "yes" } as unknown as ClientSettings, "refine_pass"), false);
});
