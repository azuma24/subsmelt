import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { test, expect, type AppFixture } from "./fixtures";

const SOURCE_TEXT = [
  ["We have to leave now, the storm", "is already rolling over the hills."],
  ["Tie up the boat."],
  ["We will leave tomorrow morning before the rain falls on the town."],
  ["Fine."],
];
// Too fast to read, an overlap and a line too long: three flags a Fix clears.
const FLAGGED: [string, string, string[]][] = [
  ["00:00:01,000", "00:00:02,500", ["Il faut partir maintenant, la tempête", "arrive déjà sur les collines au loin."]],
  ["00:00:10,000", "00:00:13,000", ["Amarre le bateau."]],
  ["00:00:12,500", "00:00:17,500", ["Nous partirons demain matin avant que la pluie ne tombe sur la ville."]],
  ["00:00:18,000", "00:00:20,000", ["Bien."]],
];
const CLEAN: [string, string, string[]][] = [
  ["00:00:01,000", "00:00:05,000", ["Il faut partir."]],
  ["00:00:10,000", "00:00:13,000", ["Amarre le bateau."]],
  ["00:00:14,000", "00:00:17,000", ["Nous partirons demain."]],
  ["00:00:18,000", "00:00:20,000", ["Bien."]],
];

const srt = (cues: [string, string, string[]][]) =>
  cues.map(([start, end, text], i) => `${i + 1}\n${start} --> ${end}\n${text.join("\n")}\n`).join("\n");
const SOURCE = srt(CLEAN.map(([start, end], i) => [start, end, SOURCE_TEXT[i]]));

/** Finished translations of the files `outputs` names, written while the server is stopped, as a job finished before counts were kept. */
async function finishedJobs(
  app: AppFixture,
  outputs: Record<string, [string, string, string[]][]>,
): Promise<Record<string, { id: number; output: string }>> {
  const jobs: Record<string, { id: number; output: string }> = {};
  for (const name of Object.keys(outputs)) {
    fs.mkdirSync(path.dirname(path.join(app.directories.media, name)), { recursive: true });
    jobs[name] = { id: await app.enqueue(name), output: "" };
  }
  expect((await fetch(`${app.url}/api/queue/stop`, { method: "POST" })).ok).toBe(true);
  for (const [name, job] of Object.entries(jobs)) {
    await expect.poll(async () => (await app.jobs()).find((each) => each.id === job.id)?.status).toBe("pending");
    job.output = (await app.jobs()).find((each) => each.id === job.id)?.output_path as string;
    fs.writeFileSync(path.join(app.directories.media, name), SOURCE);
    fs.writeFileSync(job.output, srt(outputs[name]));
  }
  await app.stop();
  for (const job of Object.values(jobs)) app.completeWhileStopped(job.id);
  await app.start();
  return jobs;
}

/** A review of the job with one flag still open and one applied, recorded while the server is stopped. */
async function reviewed(app: AppFixture, jobId: number) {
  const flag = (index: number, applied: boolean) => ({
    index,
    issue: "meaning" as const,
    note: "The source names Anchor, not Serenity.",
    suggestion: "Amarre le bateau à Anchor.",
    translation: "Amarre le bateau.",
    applied,
  });
  await app.stop();
  app.reviewWhileStopped(jobId, {
    outcome: { status: "reviewed", mode: "flag" },
    flags: [flag(2, false), flag(4, true)],
  });
  await app.start();
}

async function turnOnQualityChecks(app: AppFixture) {
  const saved = await fetch(`${app.url}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ quality_checks: "1" }),
  });
  expect(saved.ok).toBe(true);
}

const fileRow = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(name) }).first();
const needsLook = (page: Page, count: number) =>
  page.getByRole("button", { name: new RegExp(`^Needs a look\\s*${count}$`) });

test("a finished translation with flags shows a badge on its language, and Needs a look lists only those files", async ({
  page,
  app,
}) => {
  const jobs = await finishedJobs(app, { "Serenity flagged.srt": FLAGGED, "Serenity clean.srt": CLEAN });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=needsLook`);
  await expect(page.getByText("No file needs a look")).toBeVisible();
  await expect(page.getByText(/Subtitle quality checks and Translation review are both off/)).toBeVisible();

  await reviewed(app, jobs["Serenity flagged.srt"].id);
  await page.goto(`${app.url}/?status=all`);
  await expect(fileRow(page, "Serenity flagged\\.srt")).toHaveAccessibleName(/fra\s*1 review flag$/);

  await turnOnQualityChecks(app);
  await page.reload();
  const flagged = fileRow(page, "Serenity flagged\\.srt");
  await expect(flagged, "older translations are counted in the background").toHaveAccessibleName(
    /fra\s*1 review flag, 3 quality flags$/,
  );
  await expect(fileRow(page, "Serenity clean\\.srt")).not.toHaveAccessibleName(/flag/);

  await needsLook(page, 1).click();
  await expect(page).toHaveURL(/[?&]status=needsLook/);
  await expect(page.getByRole("button", { name: /Serenity clean\.srt/ })).toHaveCount(0);
  await flagged.click();
  await expect(
    page.getByRole("button", { name: "Show job details" }),
    "the row opens what it always opened",
  ).toBeVisible();

  await page.reload();
  await expect(needsLook(page, 1)).toHaveAttribute("aria-pressed", "true");
});

test("the preview's flagged-only filter covers quality flags and counts the lines it shows", async ({ page, app }) => {
  await finishedJobs(app, { "Anchor preview.srt": FLAGGED });
  await turnOnQualityChecks(app);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all`);
  await fileRow(page, "Anchor preview\\.srt").click();
  await page.getByRole("button", { name: "Preview", exact: true }).first().click();

  const onlyFlagged = page.getByRole("button", { name: "Show only 3 flagged lines" });
  await onlyFlagged.click();
  await expect(onlyFlagged).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#preview-line-4")).toHaveCount(0);
  for (const line of [1, 2, 3]) await expect(page.locator(`#preview-line-${line}`)).toBeVisible();
});

test("Fix quality runs on the picked files and on a folder, says what it fixed, and leaves no badge behind", async ({
  page,
  app,
}) => {
  const jobs = await finishedJobs(app, {
    "Serenity/Episode 1.srt": FLAGGED,
    "Serenity/Episode 2.srt": FLAGGED,
    "Anchor/Episode 3.srt": FLAGGED,
  });
  await turnOnQualityChecks(app);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=needsLook`);
  await expect(needsLook(page, 3)).toBeVisible();

  await page.getByRole("checkbox", { name: "Select Episode 1.srt" }).check();
  await page.getByRole("checkbox", { name: "Select Episode 2.srt" }).check();
  const bar = page.getByRole("region", { name: "Selected files" });
  await expect(bar).toContainText("2 fixable by rule");
  await bar.getByRole("button", { name: "Fix quality" }).click();
  await page
    .getByRole("dialog", { name: "Fix subtitle quality in 2 files?" })
    .getByRole("button", { name: "Fix", exact: true })
    .click();
  await expect(page.getByText("Fixed 6 lines in 2 files.", { exact: true })).toBeVisible();
  await expect(needsLook(page, 1)).toBeVisible();
  for (const name of ["Serenity/Episode 1.srt", "Serenity/Episode 2.srt"]) {
    expect(fs.readFileSync(path.join(app.directories.media, name), "utf8")).toBe(SOURCE);
    const words = fs.readFileSync(jobs[name].output, "utf8").replace(/\s+/g, " ");
    for (const [, , text] of FLAGGED) expect(words).toContain(text.join(" "));
  }

  await page.goto(`${app.url}/?folder=Anchor&status=all`);
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Fix quality in this folder (1)" }).click();
  await page
    .getByRole("dialog", { name: "Fix subtitle quality in 1 file?" })
    .getByRole("button", { name: "Fix", exact: true })
    .click();
  await expect(page.getByText("Fixed 3 lines in 1 file.", { exact: true })).toBeVisible();
  await expect(fileRow(page, "Episode 3\\.srt")).not.toHaveAccessibleName(/flag/);
});
