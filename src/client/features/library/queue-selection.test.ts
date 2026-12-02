import test from "node:test";
import assert from "node:assert/strict";
import { makeJob } from "../../test-fixtures";
import { inQueueOrder, queueOrder } from "../../../shared/queue-order";

test("a selection moved with Run next keeps the order the Queue lists it in, whatever order it was picked in", () => {
  const queue = queueOrder(
    [
      makeJob({ id: 10, created_at: "2026-12-01 12:00:00" }),
      makeJob({ id: 11, created_at: "2026-12-01 09:00:00" }),
      makeJob({ id: 12, created_at: "2026-12-01 10:00:00", priority: 1 }),
      makeJob({ id: 13, created_at: "2026-12-01 08:00:00", batch_id: 4, priority: -1 }),
      makeJob({ id: 14, status: "done" }),
    ],
    new Set(),
  );
  assert.deepEqual(inQueueOrder(queue, new Set([13, 10, 12, 14])), [12, 10, 13]);
});
