import test from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../../test-render";
import { makeJob } from "../../test-fixtures";
import type { Job } from "../../types";
import { JobCardMobile } from "./JobCardMobile";

const card = (job: Job) =>
  renderPage(
    <JobCardMobile
      job={job}
      currentJobId={null}
      selected={false}
      onToggleSelected={() => {}}
      onPreview={() => {}}
      onOpenLogs={() => {}}
      onOpenDetails={() => {}}
    />,
    [],
    { isMobile: true },
  );

test("a waiting job's card offers Details and Run next, and Move back once it was moved to the front", () => {
  const waiting = card(makeJob({ id: 1, status: "pending", priority: 0 }));
  assert.ok(waiting.buttons.includes("Details"));
  assert.ok(waiting.buttons.includes("Run next"));
  assert.ok(!waiting.buttons.includes("Open"), "no second button that also opens the details");

  const moved = card(makeJob({ id: 2, status: "pending", priority: 3 }));
  assert.ok(moved.buttons.includes("Move back"));
  assert.ok(!moved.buttons.includes("Run next"));
});
