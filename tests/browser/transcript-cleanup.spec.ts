import fs from "node:fs";
import path from "node:path";
import { test, expect, type AppFixture } from "./fixtures";

const srt = (texts: string[]) =>
  texts.map((text, i) => `${i + 1}\n00:00:0${i + 1},000 --> 00:00:0${i + 1},900\n${text}\n`).join("\n");

const EDITS = [
  { index: 1, before: "the anchor drops at dawn", after: "The Anchor drops at dawn." },
  { index: 3, before: "we sail tonite", after: "We sail tonight." },
];

async function cleanedJob(app: AppFixture, name: string, transcript: string[]): Promise<string> {
  const id = await app.enqueue(name);
  expect((await fetch(`${app.url}/api/queue/stop`, { method: "POST" })).ok).toBe(true);
  await expect.poll(async () => (await app.jobs()).find((job) => job.id === id)?.status).toBe("pending");
  const source = path.join(app.directories.media, name);
  const output = (await app.jobs()).find((job) => job.id === id)?.output_path as string;
  fs.writeFileSync(source, srt(transcript));
  fs.writeFileSync(output, srt(transcript.map((text) => `FR ${text}`)));
  await app.stop();
  app.completeWhileStopped(id);
  app.cleanupWhileStopped(id, transcript.length, EDITS);
  await app.start();
  return source;
}

test("the job details list the lines the cleanup changed, and Restore puts back those not changed since", async ({
  page,
  app,
}) => {
  const source = await cleanedJob(app, "Cleanup example.srt", [
    "The Anchor drops at first light.",
    "Hold the line.",
    "We sail tonight.",
  ]);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all`);
  await page
    .getByRole("button", { name: /Cleanup example\.srt/ })
    .first()
    .click();
  await page.getByRole("button", { name: "Show job details" }).click();
  const details = page.getByRole("dialog", { name: "Job Details" });
  await expect(details.getByText("Transcript cleanup fixed 2 lines")).toBeVisible();

  await details.getByRole("button", { name: "Show changed lines" }).click();
  const changes = page.getByRole("dialog", { name: "Transcript cleanup" });
  await expect(changes.getByText(/^2 lines changed on/)).toBeVisible();
  await expect(changes.getByText("Changed since", { exact: true })).toBeVisible();
  await expect(changes.getByText("The Anchor drops at first light.")).toBeVisible();
  await expect(changes.locator("ins", { hasText: "tonight." })).toBeVisible();

  await changes.getByRole("button", { name: "Restore original" }).click();
  const ask = page.getByRole("dialog", { name: "Restore the original transcript?" });
  await expect(ask).toContainText("1 line goes back to its text from before the cleanup");
  await expect(ask).toContainText(
    "1 line changed again after the cleanup, by hand or by a Corrections rule, stays as it reads now.",
  );
  await expect(ask).toContainText("Re-translate makes them again from the restored one.");
  await ask.getByRole("button", { name: "Restore", exact: true }).click();

  await expect(page.getByText("Restored 1 line to its text from before the cleanup.")).toBeVisible();
  await expect(changes.getByText(/the cleanup's changes were undone/)).toBeVisible();
  await expect(changes.getByRole("button", { name: "Restore original" })).toHaveCount(0);
  expect(fs.readFileSync(source, "utf8")).toBe(
    srt(["The Anchor drops at first light.", "Hold the line.", "we sail tonite"]),
  );

  await page.keyboard.press("Escape");
  await expect(changes).toBeHidden();
  await expect(details).toBeVisible();
});
