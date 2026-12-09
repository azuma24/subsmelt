import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";
import { caseKey } from "../../src/server/media-paths";
import { test, expect, type AppFixture } from "./fixtures";
import { post } from "./settings-helpers";

const LINE = "1\n00:00:00,000 --> 00:00:02,000\nA fictional line.\n";

async function fakeWhisper(heard: string[]) {
  const server = http.createServer(async (request, response) => {
    request.resume();
    await once(request, "end");
    if (request.url !== "/transcribe/upload/stream") return response.writeHead(404).end();
    const result = { type: "result", ok: true, language: heard.shift() ?? "en", segments: 1, content: LINE };
    response.writeHead(200, { "content-type": "application/x-ndjson" }).end(`${JSON.stringify(result)}\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function transcribedAsKorean(app: AppFixture, whisperUrl: string) {
  expect(
    (
      await post(app, {
        transcription_enabled: "1",
        transcription_backend_url: whisperUrl,
        transcription_audio_only_upload: "0",
        transcription_language: "auto",
      })
    ).ok,
  ).toBe(true);
  const folder = path.join(app.directories.media, "Serenity");
  fs.mkdirSync(folder, { recursive: true });
  const video = path.join(folder, "Show.mkv");
  fs.writeFileSync(video, "video");
  const transcribe = await fetch(`${app.url}/api/transcribe/work`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ inputs: [{ kind: "file", input: video, request: { postAction: "transcribe_only" } }] }),
  });
  expect(transcribe.status).toBe(202);
  const korean = path.join(folder, "Show.kor.srt");
  await expect.poll(() => fs.existsSync(korean)).toBe(true);

  expect((await fetch(`${app.url}/api/queue/stop`, { method: "POST" })).ok).toBe(true);
  const queued = await fetch(`${app.url}/api/jobs/translate-file`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ srtPath: korean, taskId: 1 }),
  });
  const { jobId } = (await queued.json()) as { jobId: number };
  const french = path.join(folder, "Show.fr.srt");
  fs.writeFileSync(french, "1\n00:00:00,000 --> 00:00:02,000\nUne ligne fictive.\n");
  await app.stop();
  const database = new Database(path.join(app.directories.data, "subsmelt.db"));
  try {
    database
      .prepare(
        "UPDATE jobs SET status = 'done', output_path = ?, output_claim = ?, updated_at = datetime('now') WHERE id = ?",
      )
      .run(french, caseKey(french), jobId);
  } finally {
    database.close();
  }
  await app.start();
  return { folder, video };
}

test("a transcript heard as the wrong language is transcribed again and its translation replaced", async ({
  page,
  app,
}) => {
  const whisper = await fakeWhisper(["ko", "ja"]);
  try {
    const { folder } = await transcribedAsKorean(app, whisper.url);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(app.url);
    await page
      .getByRole("button", { name: /Show\.mkv/ })
      .first()
      .click();
    const open = page.getByRole("button", { name: "Transcribe again as…, Show.kor.srt" });
    await open.click();

    const dialog = page.getByRole("dialog", { name: "Transcribe again" });
    const language = dialog.getByRole("combobox", { name: "Language spoken in the video" });
    await expect(language).toBeFocused();
    await expect(dialog.getByText("Show.kor.srt was transcribed as Korean.")).toBeVisible();
    await expect(dialog.getByText("Translation to French · removed")).toBeVisible();
    const start = dialog.getByRole("button", { name: "Transcribe again and remove 1 translation" });
    await expect(start).toBeDisabled();

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(open).toBeFocused();

    await open.click();
    await language.selectOption("ja");
    await expect(dialog.getByText("Removed. The new transcript is Show.jpn.srt.")).toBeVisible();
    await start.click();

    await expect(page.getByText(/Show\.kor\.srt replaced by Show\.jpn\.srt\. Removed 1 translation\./)).toBeVisible();
    expect(fs.readdirSync(folder).sort()).toEqual(["Show.jpn.srt", "Show.mkv"]);
    await expect(page.getByRole("button", { name: "Transcribe again as…, Show.jpn.srt" })).toBeVisible();
  } finally {
    await whisper.close();
  }
});
