import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  chatCompletion,
  config,
  db,
  mediaDir,
  queue,
  splitSrt,
  useConnections,
  useSplitFetch,
} from "../queue-split-harness.js";

test("a playlist detects each source even when its target is configured for a fixed library language", async (t) => {
  const task = config.createTask({
    source_lang: "German",
    target_lang: "Italian",
    lang_code: "ita",
    output_pattern: "{{name}}.{{lang_code}}.srt",
    enabled: 0,
  }).lastInsertRowid;
  useConnections("parallel", [
    { id: "a", label: "Host A", provider: "local", model: "m", endpoint: "http://a.test/v1", order: 0 },
  ]);
  const prompts: string[] = [];
  useSplitFetch(t, (info, init) => {
    if (info.kind === "analysis") return chatCompletion("Summary.");
    const { messages } = JSON.parse(String(init?.body));
    prompts.push(messages.find((m: { role: string }) => m.role === "system").content);
    return chatCompletion(JSON.stringify(info.lines.map((line) => `Z-${line}`)));
  });

  for (const folder of ["YouTube/AI", "YouTube Archive"]) {
    const stem = path.join(mediaDir, folder, "Talk");
    fs.mkdirSync(path.dirname(stem), { recursive: true });
    fs.writeFileSync(`${stem}.mp4`, "");
    fs.writeFileSync(`${stem}.jpn.srt`, splitSrt(2));
    const job = db.createJob({
      task_id: task,
      srt_path: `${stem}.jpn.srt`,
      output_path: `${stem}.ita.srt`,
      video_path: `${stem}.mp4`,
    });
    await queue.processQueue();
    const row = db.getJob(Number(job.lastInsertRowid));
    assert.equal(row?.status, "done", row?.error ?? "");
  }
  assert.match(prompts[0], /detect automatically from the input cues/);
  assert.match(prompts[1], /Source subtitle language: German/);
  assert.equal(config.getTask(task)?.source_lang, "German");
});
