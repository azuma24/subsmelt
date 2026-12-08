import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { test, expect, type AppFixture } from "./fixtures";

interface Cue {
  start: string;
  end: string;
  text: string[];
}

const LONG_LINE = "Nous partirons demain matin avant que la pluie ne tombe sur la ville.";

// Source and translation share their cue times, so the bilingual download is offered until a timing fix.
// Cue 1 shows 74 characters for 1.5 s, cue 2 runs 0.5 s into cue 3, and cue 3 is one 69-character line.
const TIMES: [string, string][] = [
  ["00:00:01,000", "00:00:02,500"],
  ["00:00:10,000", "00:00:13,000"],
  ["00:00:12,500", "00:00:17,500"],
  ["00:00:18,000", "00:00:20,000"],
];
const SOURCE_TEXT = [
  ["We have to leave now, the storm", "is already rolling over the hills."],
  ["Tie up the boat."],
  ["We will leave tomorrow morning before the rain falls on the town."],
  ["Fine."],
];
const OUTPUT_TEXT = [
  ["Il faut partir maintenant, la tempête", "arrive déjà sur les collines au loin."],
  ["Amarre le bateau."],
  [LONG_LINE],
  ["Bien."],
];

const srt = (texts: string[][]) =>
  texts.map((text, i) => `${i + 1}\n${TIMES[i][0]} --> ${TIMES[i][1]}\n${text.join("\n")}\n`).join("\n");
const SOURCE = srt(SOURCE_TEXT);

function readCues(file: string): Cue[] {
  const blocks = fs
    .readFileSync(file, "utf8")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .trim()
    .split(/\n{2,}/);
  return blocks.map((block) => {
    const [, timing, ...text] = block.split("\n");
    const [start, end] = timing.split(" --> ").map((time) => time.trim());
    return { start, end, text };
  });
}

/** A done job for `name` whose source and output are the cues above. */
async function flaggedJob(app: AppFixture, name: string): Promise<{ source: string; output: string }> {
  const id = await app.enqueue(name);
  expect((await fetch(`${app.url}/api/queue/stop`, { method: "POST" })).ok).toBe(true);
  await expect.poll(async () => (await app.jobs()).find((job) => job.id === id)?.status).toBe("pending");
  const source = path.join(app.directories.media, name);
  const output = (await app.jobs()).find((job) => job.id === id)?.output_path as string;
  fs.writeFileSync(source, SOURCE);
  fs.writeFileSync(output, srt(OUTPUT_TEXT));
  await app.stop();
  app.completeWhileStopped(id);
  await app.start();
  return { source, output };
}

async function openFile(page: Page, app: AppFixture) {
  await page.goto(`${app.url}/?status=all`);
  await page
    .getByRole("button", { name: /Quality example\.srt/ })
    .first()
    .click();
}

async function openDetails(page: Page) {
  await page.getByRole("button", { name: "Show job details" }).click();
  const details = page.getByRole("dialog", { name: "Job Details" });
  await expect(details).toBeVisible();
  return details;
}

test("quality checks count flagged lines, mark them in the preview, and Fix changes only end times and line breaks", async ({
  page,
  app,
}) => {
  const { source, output } = await flaggedJob(app, "Quality example.srt");
  const saved = await fetch(`${app.url}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ quality_checks: "1" }),
  });
  expect(saved.ok).toBe(true);
  await page.setViewportSize({ width: 1280, height: 900 });

  await openFile(page, app);
  let details = await openDetails(page);
  for (const chip of ["1 too fast to read", "1 overlaps the next line", "1 line too long"]) {
    await expect(details.getByText(chip, { exact: true })).toBeVisible();
  }
  await expect(details.getByText(/too short/)).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Preview", exact: true }).first().click();
  const issues = (line: number) => page.locator(`#preview-line-${line}`).getByRole("list", { name: "Quality issues" });
  await expect(issues(1)).toHaveText(/^Too fast · [\d.]+ cps \(max [\d.]+\)$/);
  await expect(issues(2)).toHaveText("Overlaps next by 0.5 s");
  await expect(issues(3)).toHaveText(/^Line 69 characters \(max \d+\)$/);
  await expect(issues(4)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Download bilingual SRT" })).toBeVisible();
  await page.keyboard.press("Escape");

  details = await openDetails(page);
  await details.getByRole("button", { name: "Fix", exact: true }).click();
  const ask = page.getByRole("dialog", { name: "Fix subtitle quality?" });
  await expect(ask).toContainText(path.basename(output));
  await expect(ask).toContainText("the bilingual download is no longer offered for this file");
  await ask.getByRole("button", { name: "Fix", exact: true }).click();
  await expect(page.getByText("Fixed 3 lines.", { exact: true })).toBeVisible();
  await expect(details.getByText("No quality issues")).toBeVisible();

  const cues = readCues(output);
  expect(cues.map((cue) => cue.start)).toEqual(TIMES.map(([start]) => start));
  expect(cues.map((cue) => cue.text.join(" "))).toEqual(OUTPUT_TEXT.map((text) => text.join(" ")));
  expect(cues[0].end > TIMES[0][1], "the too-fast cue stays on screen longer").toBe(true);
  expect(cues[1].end).toBe(cues[2].start);
  expect(cues[2].text.length, "the long line is wrapped").toBeGreaterThan(1);
  expect(cues[3].end).toBe(TIMES[3][1]);
  expect(fs.readFileSync(source, "utf8")).toBe(SOURCE);

  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Preview", exact: true }).first().click();
  await expect(page.locator("#preview-line-1")).toBeVisible();
  await expect(page.getByRole("list", { name: "Quality issues" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Download bilingual SRT" })).toHaveCount(0);
});
