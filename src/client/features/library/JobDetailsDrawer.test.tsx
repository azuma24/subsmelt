import test from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../../test-render";
import { makeJob } from "../../test-fixtures";
import type { Job } from "../../types";
import { JobDetailsDrawer } from "./JobDetailsDrawer";

const renderDrawer = (job: Job) =>
  renderPage(<JobDetailsDrawer job={job} open onClose={() => {}} onOpenLogs={() => {}} />);

const finished = (lines: Partial<Job>) =>
  makeJob({
    id: 7,
    status: "done",
    srt_path: "/media/Serenity/Episode 1.en.srt",
    total_cues: 120,
    completed_cues: 120,
    ...lines,
  });

test("a finished job's details say how many lines kept their source text and stayed untranslated", () => {
  const drawer = renderDrawer(finished({ kept_source_lines: 3, untranslated_lines: 1 }));
  assert.match(drawer.text, /120 \/ 120 3 lines kept their source text 1 line stayed untranslated/);
});

test("a job whose every line was translated shows no such note", () => {
  const drawer = renderDrawer(finished({ kept_source_lines: 0, untranslated_lines: 0 }));
  assert.doesNotMatch(drawer.text, /kept their source text|stayed untranslated/);
});
