import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

/** Counts the settings saves the page sends from now on. */
function countSaves(page: Page): () => number {
  let saves = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/settings") saves++;
  });
  return () => saves;
}

const connectionLabel = async (app: { settings: () => Promise<Record<string, string>> }) =>
  JSON.parse((await app.settings()).llm_connections)[0].label;

test("connection edits save on their own and survive a browser reload", async ({ page, app }) => {
  await page.goto(`${app.url}/settings`);
  const name = page.getByLabel("Connection name", { exact: true });
  await expect(name).toHaveValue("Browser connection");
  await name.fill("Saved browser connection");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await expect.poll(() => connectionLabel(app)).toBe("Saved browser connection");
  await page.reload();
  await expect(name).toHaveValue("Saved browser connection");
});

test("a toggle saves at once and says so", async ({ page, app }) => {
  await page.goto(`${app.url}/settings?section=stt`);
  const saves = countSaves(page);
  await page.getByRole("checkbox", { name: "Enable speech-to-text" }).check();
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  expect((await app.settings()).transcription_enabled).toBe("1");
  expect(saves()).toBe(1);
});

test("typing in a text field sends one save after the typing stops, not one per key", async ({ page, app }) => {
  await page.goto(`${app.url}/settings`);
  const name = page.getByLabel("Connection name", { exact: true });
  await expect(name).toHaveValue("Browser connection");
  const saves = countSaves(page);
  await name.fill("");
  await name.pressSequentially("Typed connection", { delay: 40 });
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await expect.poll(() => connectionLabel(app)).toBe("Typed connection");
  expect(saves()).toBe(1);
});

test("a failed settings save keeps the edit, says why, and Retry saves it", async ({ page, app }) => {
  await page.goto(`${app.url}/settings`);
  const name = page.getByLabel("Connection name", { exact: true });
  await expect(name).toHaveValue("Browser connection");
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Browser-test save failure" }),
      });
    } else await route.continue();
  });
  await name.fill("Retained browser connection");
  await expect(page.getByRole("status").filter({ hasText: "Couldn't save" })).toBeVisible();
  await expect(page.getByText("Browser-test save failure")).toBeVisible();
  await expect(name).toHaveValue("Retained browser connection");
  expect(await connectionLabel(app)).toBe("Browser connection");
  await page.unroute("**/api/settings");
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await expect(page.getByText("Browser-test save failure")).toBeHidden();
  await expect.poll(() => connectionLabel(app)).toBe("Retained browser connection");
  await page.reload();
  await expect(name).toHaveValue("Retained browser connection");
});

test("leaving Settings while a typed edit waits to save still saves it, and a reload asks first instead", async ({
  page,
  app,
}) => {
  await page.goto(`${app.url}/settings`);
  const name = page.getByLabel("Connection name", { exact: true });
  await expect(name).toHaveValue("Browser connection");
  await name.fill("Left before the pause");
  await page.getByRole("link", { name: "Languages" }).first().click();
  await expect.poll(() => connectionLabel(app)).toBe("Left before the pause");

  await page.goto(`${app.url}/settings`);
  await expect(name).toHaveValue("Left before the pause");
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.type());
    void dialog.accept();
  });
  await name.fill("Reloaded before the pause");
  await page.reload();
  await expect(name).toHaveValue("Left before the pause");
  expect(dialogs).toEqual(["beforeunload"]);
  expect(await connectionLabel(app)).toBe("Left before the pause");
});

test("a correction list saves on its own once it is valid, and says what holds it back until then", async ({
  page,
  app,
}) => {
  await page.goto(`${app.url}/settings?section=corrections`);
  await page.getByRole("button", { name: "New list" }).click();
  await expect(page.getByText(/before saving/)).toBeVisible();
  await page.getByRole("combobox", { name: "Add folder…" }).selectOption({ label: "Whole library" });
  await expect(page.getByText(/before saving/)).toBeHidden();
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  const lists = JSON.parse((await app.settings()).correction_rule_sets) as { name: string; paths: string[] }[];
  expect(lists.map((list) => [list.name, list.paths])).toEqual([["New list", [""]]]);
});

test("Settings offers no control before it shows the saved values, so an early click keeps them", async ({
  page,
  app,
}) => {
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() === "GET") await delay(800);
    await route.continue();
  });
  await page.addInitScript(() => {
    const seen = window as unknown as { firstControlValues?: string[] };
    new MutationObserver(() => {
      const main = document.querySelector("main");
      if (!main || seen.firstControlValues) return;
      const controls = [...main.querySelectorAll<HTMLInputElement>("input, select, textarea")];
      const add = [...main.querySelectorAll("button")].find((button) => button.textContent?.includes("Add connection"));
      if (controls.length === 0 && !add) return;
      seen.firstControlValues = controls.map((control) => control.value);
      add?.click();
    }).observe(document, { subtree: true, childList: true });
  });

  await page.goto(`${app.url}/settings?section=llm`);
  await expect(page.getByRole("button", { name: "+ Add connection" })).toBeVisible();
  expect(
    await page.evaluate(() => (window as unknown as { firstControlValues?: string[] }).firstControlValues),
  ).toContain("Browser connection");
  await expect
    .poll(async () =>
      (JSON.parse((await app.settings()).llm_connections) as { label: string }[]).map((connection) => connection.label),
    )
    .toEqual(["Browser connection", "Connection 2"]);
});

test("a load that keeps failing keeps its error and Retry through every refetch", async ({ context, app }) => {
  test.setTimeout(60_000);
  const surfaces = [
    { path: "/settings/logs", api: "/api/logs", message: "Could not load log entries", refetch: "poll" },
    {
      path: "/whisper",
      api: "/api/transcribe/history",
      message: "Could not load recent transcriptions",
      refetch: "poll",
    },
    { path: "/settings", api: "/api/settings", message: "Could not load settings", refetch: "Retry" },
  ] as const;
  const opened = await Promise.all(
    surfaces.map(async (surface) => {
      const page = await context.newPage();
      let requests = 0;
      await page.route(
        (url) => url.pathname === surface.api,
        async (route) => {
          if (route.request().method() !== "GET") return route.continue();
          requests++;
          await route.fulfill({ status: 500, json: { error: "Browser-test outage" } });
        },
      );
      await page.goto(`${app.url}${surface.path}`);
      const alert = page.getByRole("alert").filter({ hasText: surface.message });
      await expect(alert.getByRole("button", { name: "Retry" })).toBeVisible({ timeout: 20_000 });
      await page.evaluate((message) => {
        const watch = window as unknown as { alertSamples: number; alertGaps: number };
        watch.alertSamples = 0;
        watch.alertGaps = 0;
        setInterval(() => {
          const shown = [...document.querySelectorAll('[role="alert"]')].some(
            (alert) =>
              alert.textContent?.includes(message) &&
              [...alert.querySelectorAll("button")].some((button) =>
                /^Retry(ing…)?$/.test(button.textContent?.trim() ?? ""),
              ),
          );
          watch.alertSamples++;
          if (!shown) watch.alertGaps++;
        }, 25);
      }, surface.message);
      return { ...surface, page, alert, requestsBefore: requests, requests: () => requests };
    }),
  );

  for (const surface of opened) {
    if (surface.refetch === "Retry") await surface.alert.getByRole("button", { name: "Retry" }).click();
  }
  // Each query update restarts the poll timer, so the first poll after an error comes a full interval (8 s, 10 s) later.
  await delay(11_000);

  for (const surface of opened) {
    const watch = await surface.page.evaluate(() => {
      const { alertSamples, alertGaps } = window as unknown as { alertSamples: number; alertGaps: number };
      return { alertSamples, alertGaps };
    });
    expect
      .soft(surface.requests(), `${surface.path} refetched after its first error`)
      .toBeGreaterThan(surface.requestsBefore);
    expect.soft(watch.alertSamples, `${surface.path} was sampled`).toBeGreaterThan(0);
    expect.soft(watch.alertGaps, `samples on ${surface.path} without its error and Retry`).toBe(0);
  }
});

test("a keyboard Retry keeps focus on the region, which says it is loading until the entries arrive", async ({
  page,
  app,
}) => {
  test.setTimeout(45_000);
  let failing = true;
  await page.route(
    (url) => url.pathname === "/api/logs",
    async (route) => {
      if (failing) return route.fulfill({ status: 500, json: { error: "Browser-test outage" } });
      await delay(1_000);
      await route.continue();
    },
  );
  await page.goto(`${app.url}/settings/logs`);
  const region = page.getByRole("group", { name: "Logs", exact: true });
  const retry = region.getByRole("button", { name: "Retry" });
  await expect(retry).toBeVisible({ timeout: 20_000 });
  expect((await retry.boundingBox())?.height).toBeGreaterThanOrEqual(44);

  failing = false;
  await retry.focus();
  await page.keyboard.press("Enter");
  await expect(region).toBeFocused();
  await expect(region).toHaveAttribute("aria-busy", "true");
  await expect(region.getByRole("status")).toHaveText("Loading…");

  await expect(page.locator("header").getByText(/^\d+ entries$/)).toBeVisible();
  await expect(region).toBeFocused();
  await expect(region).toHaveAttribute("aria-busy", "false");
  await expect(region.getByRole("alert")).toHaveCount(0);
});

test("Logs keeps its list in place while it loads, and keeps the current list while a filter loads", async ({
  page,
  app,
}) => {
  await page.route(
    (url) => url.pathname === "/api/logs",
    async (route) => {
      await delay(800);
      await route.continue();
    },
  );
  await page.goto(`${app.url}/settings/logs`);
  const region = page.getByRole("group", { name: "Logs", exact: true });
  const count = page.locator("header").getByText(/^(\d+ entries|Loading…)$/);
  await expect(region).toHaveAttribute("aria-busy", "true");
  await expect(count).toHaveText("Loading…");
  const loadingTop = (await region.boundingBox())?.y;
  await expect(count).toHaveText(/^\d+ entries$/);
  expect((await region.boundingBox())?.y).toBe(loadingTop);

  const startup = region.getByText(/SubSmelt started on/).first();
  await expect(startup).toBeVisible();
  await page.getByRole("button", { name: "Info", exact: true }).click();
  await expect(count).toHaveText("Loading…");
  await expect(region).toHaveAttribute("aria-busy", "true");
  await expect(startup).toBeVisible();
  await expect(region).toHaveAttribute("aria-busy", "true");
  await expect(count).toHaveText(/^\d+ entries$/);
});

test("the Logs Overview opens closed, and stays open across a reload once opened", async ({ page, app }) => {
  await page.goto(`${app.url}/settings/logs`);
  const overview = page.getByRole("button", { name: "Overview", exact: true });
  await expect(overview).toHaveAttribute("aria-expanded", "false");

  await overview.click();
  await page.reload();
  await expect(overview).toHaveAttribute("aria-expanded", "true");

  await overview.click();
  await page.reload();
  await expect(overview).toHaveAttribute("aria-expanded", "false");
});

test("Reset on the shipped prompt keeps exactly the prompt the server ships", async ({ page, app }) => {
  const shipped = (await app.settings()).prompt;
  await page.goto(`${app.url}/settings?section=engine`);
  const prompt = page.getByRole("textbox", { name: "System Prompt" });
  await expect(prompt).toHaveValue(shipped);
  await page.getByRole("button", { name: "Reset to default" }).click();
  await expect(prompt).toHaveValue(shipped);
  await page.reload();
  await expect(prompt).toHaveValue(shipped);
});

test("Reset asks before it replaces a custom prompt, then saves the server's default", async ({ page, app }) => {
  const shipped = (await app.settings()).prompt;
  const custom = "Translate every line into {{lang}} for a fictional film festival.";
  const saved = await fetch(`${app.url}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: custom }),
  });
  expect(saved.ok).toBe(true);
  await page.goto(`${app.url}/settings?section=engine`);
  const prompt = page.getByRole("textbox", { name: "System Prompt" });
  await expect(prompt).toHaveValue(custom);
  const reset = page.getByRole("button", { name: "Reset to default" });
  const dialog = page.getByRole("dialog");

  await reset.click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(prompt).toHaveValue(custom);

  await reset.click();
  await dialog.getByRole("button", { name: "Reset to default" }).click();
  await expect(prompt).toHaveValue(shipped);
  await expect.poll(async () => (await app.settings()).prompt).toBe(shipped);
});

test("Stop interrupts a running translation and leaves it ready to resume", async ({ page, app }) => {
  const id = await app.enqueue("Stop example.srt");
  await page.goto(app.url);
  await expect.poll(app.heldCalls).toBeGreaterThan(0);
  await page.getByRole("button", { name: /Stop$/ }).click();
  await expect.poll(async () => (await app.jobs()).find((job) => job.id === id)?.status).toBe("pending");
  await expect(page.getByRole("button", { name: /Run All/ })).toBeVisible();
  expect(fs.existsSync((await app.jobs()).find((job) => job.id === id)!.output_path)).toBe(false);
  await page.reload();
  await expect(page.getByRole("button", { name: /Run All/ })).toBeVisible();
});

test("Cancel ends an individual translation and keeps its cancelled state", async ({ page, app }) => {
  const id = await app.enqueue("Cancel example.srt");
  await page.goto(app.url);
  await expect.poll(app.heldCalls).toBeGreaterThan(0);
  await page.getByRole("button", { name: /^Cancel example\.srt/ }).click();
  const panel = page.getByRole("complementary");
  await panel.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.poll(async () => (await app.jobs()).find((job) => job.id === id)?.error).toBe("Cancelled by user");
  await page.reload();
  await page.getByRole("button", { name: /^Cancel example\.srt/ }).click();
  await expect(panel.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
  expect((await app.jobs()).find((job) => job.id === id)?.status).toBe("error");
});

test("a job that started before live updates connected shows as running", async ({ page, app }) => {
  const id = await app.enqueue("Early example.srt");
  await expect.poll(app.heldCalls).toBeGreaterThan(0);
  // The first list the page loads predates the start, whose event it never received.
  await page.route(
    "**/api/jobs",
    async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { jobs: { id: number; status: string }[] };
      for (const job of body.jobs) if (job.id === id) job.status = "pending";
      await route.fulfill({ response, json: body });
    },
    { times: 1 },
  );
  await page.goto(app.url);
  await page.getByRole("button", { name: /Early example\.srt/ }).click();
  await expect(page.getByRole("complementary").getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
});

test("the open browser reconciles job state after the server reconnects", async ({ page, app }) => {
  const id = await app.enqueue("Reconnect example.srt");
  await page.goto(app.url);
  await expect.poll(app.heldCalls).toBeGreaterThan(0);
  await page.getByRole("button", { name: /Stop$/ }).click();
  await expect.poll(async () => (await app.jobs()).find((job) => job.id === id)?.status).toBe("pending");
  await expect(page.getByRole("button", { name: /Run All/ })).toBeVisible();
  await app.stop();
  app.completeWhileStopped(id);
  const reconnected = page.waitForResponse(
    (response) => response.url() === `${app.url}/api/events` && response.status() === 200,
  );
  await app.start();
  await reconnected;
  const row = page.getByRole("button", { name: /Reconnect example\.srt/ });
  await expect(row.getByRole("img", { name: "Done", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /Run All/ })).toHaveCount(0);
});

test("a long Library list on a phone scrolls inside the app, not the whole page", async ({ page, app }) => {
  for (let index = 1; index <= 30; index++) await app.enqueue(`Phone example ${index}.srt`);
  await page.setViewportSize({ width: 375, height: 667 });
  await page.goto(`${app.url}/?status=all`);
  await expect(page.getByText("Phone example 30.srt").first()).toBeVisible();
  const document_ = await page.evaluate(() => ({
    height: document.documentElement.scrollHeight,
    viewport: document.documentElement.clientHeight,
  }));
  expect(document_.height).toBe(document_.viewport);
});

test("a Library of hundreds of files mounts only the rows near the screen", async ({ page, app }) => {
  const count = 300;
  for (let index = 1; index <= count; index++) app.addSubtitle(`Long list ${String(index).padStart(3, "0")}.srt`);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${app.url}/?status=all`);
  await expect(page.getByRole("button", { name: /Long list 001\.srt/ })).toBeVisible();
  expect(await page.getByRole("button", { name: /Long list \d+\.srt/ }).count()).toBeLessThan(80);

  await page.locator("main").evaluate((main) => main.scrollTo(0, main.scrollHeight));
  await expect(page.getByRole("button", { name: /Long list 300\.srt/ })).toBeVisible();
  // The search and status chips stay on screen at the bottom of the list.
  await expect(page.getByRole("searchbox")).toBeInViewport();
});

test("files in the YouTube folder sort by their dates, newest or oldest first", async ({ page, app }) => {
  const dates = { Alpha: "2026-03-01", Beta: "2026-06-01", Gamma: "2026-01-01" };
  for (const [name, date] of Object.entries(dates)) {
    app.addSubtitle(`YouTube/AI/${name}.en.srt`);
    await app.enqueue(`YouTube/AI/${name}.en.srt`);
    const file = `${app.directories.media}/YouTube/AI/${name}.en.srt`;
    fs.utimesSync(file, new Date(date), new Date(date));
  }
  const order = async (sort: string) => {
    await page.goto(`${app.url}/?status=all&folder=YouTube/AI&sort=${sort}`);
    const rows = page.getByRole("button", { name: /^(Alpha|Beta|Gamma)\.en\.srt/ });
    await expect(rows).toHaveCount(3);
    return (await rows.allTextContents()).map((text) => text.match(/Alpha|Beta|Gamma/)?.[0]);
  };
  expect(await order("date-desc")).toEqual(["Beta", "Alpha", "Gamma"]);
  expect(await order("date-asc")).toEqual(["Gamma", "Alpha", "Beta"]);
});

test("finished files in the YouTube folder show what is still on disk", async ({ page, app }) => {
  const names = ["Kept", "Untranslated", "Deleted"];
  const ids: number[] = [];
  for (const name of names) {
    app.addSubtitle(`YouTube/AI/${name}.en.srt`);
    ids.push(await app.enqueue(`YouTube/AI/${name}.en.srt`));
  }
  const { jobs } = (await (await fetch(`${app.url}/api/jobs`)).json()) as {
    jobs: { id: number; srt_path: string; output_path: string }[];
  };
  const job = (index: number) => jobs.find((candidate) => candidate.id === ids[index])!;
  await app.stop();
  for (const id of ids) app.completeWhileStopped(id);
  fs.writeFileSync(job(0).output_path, "1\n00:00:00,000 --> 00:00:02,000\nUne salutation.\n");
  fs.rmSync(job(2).srt_path);
  await app.start();

  await page.goto(`${app.url}/?status=all&folder=YouTube/AI`);
  const row = (name: string) => page.getByRole("button", { name: new RegExp(`^${name}\\.en\\.srt`) });
  await expect(row("Kept").getByRole("img", { name: "Done", exact: true })).toBeVisible();
  await expect(row("Untranslated").getByRole("img", { name: "New", exact: true })).toBeVisible();
  await expect(row("Untranslated").getByRole("img", { name: "Done", exact: true })).toHaveCount(0);
  await expect(row("Deleted")).toHaveCount(0);
});

test("an idle Library or Whisper page leaves transcription work to live updates", async ({ page, app }) => {
  const workPath = "/api/transcribe/work";
  let polls = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === workPath) polls++;
  });
  for (const path of ["/", "/whisper"]) {
    const settled = Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === workPath),
      page.waitForResponse((response) => response.url() === `${app.url}/api/events` && response.status() === 200),
    ]);
    await page.goto(`${app.url}${path}`);
    await settled;
    polls = 0;
    await page.waitForTimeout(5_000);
    expect(polls, `requests for ${workPath} on ${path} in 5 s`).toBeLessThan(2);
  }
});

test("on a phone the first file row sits near the top of the screen", async ({ page, app }) => {
  for (let index = 1; index <= 5; index++) app.addSubtitle(`Near the top ${index}.srt`);
  await page.setViewportSize({ width: 375, height: 812 });
  // A finished setup: the first-run checklist is dismissed.
  await page.addInitScript(() => localStorage.setItem("subsmelt_setup_dismissed", "1"));
  await page.goto(`${app.url}/?status=all`);
  const first = page.getByRole("button", { name: /Near the top 1\.srt/ });
  await expect(first).toBeVisible();
  const box = await first.boundingBox();
  expect(box?.y).toBeLessThan(260);
});

test("a selection removes the waiting translations of the files picked, and no other file's", async ({ page, app }) => {
  const running = await app.enqueue("Picked one.srt");
  await expect.poll(app.heldCalls).toBeGreaterThan(0);
  await app.enqueue("Picked two.srt");
  const untouched = await app.enqueue("Left alone.srt");
  await page.goto(`${app.url}/?status=all`);
  await page.getByRole("checkbox", { name: "Select Picked one.srt" }).check();
  await page.getByRole("checkbox", { name: "Select Picked two.srt" }).check();
  const bar = page.getByRole("region", { name: "Selected files" });
  await expect(bar).toContainText("2 files selected");
  await expect(bar).toContainText("1 waiting");
  await bar.getByRole("button", { name: "Remove from queue" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).click();
  await expect
    .poll(async () => (await app.jobs()).map((job) => job.id).sort((a, b) => a - b))
    .toEqual([running, untouched]);
  expect((await app.jobs()).find((job) => job.id === running)?.status).toBe("translating");
  await expect(bar).toBeHidden();
});

test("on a phone, Select all picks only the files the search shows, and Run next moves just their jobs", async ({
  page,
  app,
}) => {
  await app.enqueue("Later one.srt");
  await expect.poll(app.heldCalls).toBeGreaterThan(0);
  const later = await app.enqueue("Later two.srt");
  const picks = [await app.enqueue("Pick three.srt"), await app.enqueue("Pick four.srt")];
  await page.setViewportSize({ width: 375, height: 812 });
  await page.addInitScript(() => localStorage.setItem("subsmelt_setup_dismissed", "1"));
  await page.goto(`${app.url}/?status=all`);
  await page.getByRole("searchbox").fill("Pick");
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Select all 2 shown" }).click();
  const bar = page.getByRole("region", { name: "Selected files" });
  await expect(bar).toContainText("2 files selected");
  await expect(bar).toContainText("2 waiting");
  await expect(bar).toBeInViewport();
  const checkbox = page.getByRole("checkbox", { name: "Select Pick three.srt" });
  await expect(checkbox).toBeChecked();
  const target = await checkbox.locator("xpath=ancestor::label[1]").boundingBox();
  expect(Math.min(target?.width ?? 0, target?.height ?? 0)).toBeGreaterThanOrEqual(44);
  for (const button of await bar.getByRole("button").all()) {
    expect((await button.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
  await bar.getByRole("button", { name: "Run next" }).click();
  await expect
    .poll(async () => {
      const jobs = await app.jobs();
      const priority = (id: number) => jobs.find((job) => job.id === id)?.priority ?? 0;
      return picks.every((id) => priority(id) > priority(later));
    })
    .toBe(true);
});

test("Translate on a row queues the file's untranslated language without opening its panel", async ({ page, app }) => {
  const saved = await fetch(`${app.url}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ translate_without_video: "on" }),
  });
  expect(saved.ok).toBe(true);
  app.addSubtitle("Row button example.en.srt");
  await page.goto(`${app.url}/?status=all`);
  await page.getByRole("button", { name: "Translate: Row button example.en.srt" }).click();
  await expect.poll(async () => (await app.jobs()).length).toBe(1);
  await expect(page.getByRole("heading", { name: "Row button example.en.srt" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Translate: Row button example.en.srt" })).toHaveCount(0);
});

test("while a Translate runs only its own job, the band says what runs, Run next joins that run and Run All adds the rest", async ({
  page,
  app,
}) => {
  const status = async (id: number) => (await app.jobs()).find((job) => job.id === id)?.status;
  const leftOut: number[] = [];
  for (const name of ["Left out one.srt", "Left out two.srt"]) {
    const id = await app.enqueue(name);
    await expect.poll(() => status(id)).toBe("translating");
    expect((await fetch(`${app.url}/api/queue/stop`, { method: "POST" })).ok).toBe(true);
    await expect.poll(() => status(id)).toBe("pending");
    leftOut.push(id);
  }
  const chosen = await app.enqueue("Chosen example.srt");
  await expect.poll(() => status(chosen)).toBe("translating");

  await page.goto(`${app.url}/?status=all`);
  const band = page.getByRole("region", { name: "Queue running" });
  await expect(band).toContainText("1 chosen translation in this run · 2 more wait for Run All");
  await expect(band.getByRole("button", { name: "▶ Run All" })).toBeVisible();

  await page.getByRole("checkbox", { name: "Select Left out one.srt" }).check();
  await page.getByRole("region", { name: "Selected files" }).getByRole("button", { name: "Run next" }).click();
  await expect(page.getByText("1 job moves to the front of the queue.")).toBeVisible();
  await expect(band).toContainText("2 chosen translations in this run · 1 more waits for Run All");

  await band.getByRole("button", { name: "▶ Run All" }).click();
  await expect(page.getByText("The rest of the queue runs after the chosen translations")).toBeVisible();
  await expect(band).toContainText("2 more in queue");
  await expect(band.getByRole("button", { name: "▶ Run All" })).toBeHidden();

  for (const [ended, next] of [
    [chosen, leftOut[0]],
    [leftOut[0], leftOut[1]],
  ]) {
    expect((await fetch(`${app.url}/api/jobs/${ended}/cancel`, { method: "POST" })).ok).toBe(true);
    await expect.poll(() => status(next)).toBe("translating");
  }
});

test("Run on a selection says what the queue did with the files: started them, added them to a run, already had them, or waits", async ({
  page,
  app,
}) => {
  const id = await app.enqueue("Run toast example.srt");
  await expect.poll(app.heldCalls).toBeGreaterThan(0);
  expect((await fetch(`${app.url}/api/queue/stop`, { method: "POST" })).ok).toBe(true);
  await expect.poll(async () => (await app.jobs()).find((job) => job.id === id)?.status).toBe("pending");
  let outcome = "";
  await page.route("**/api/queue/start", (route) => route.fulfill({ json: { ok: true, outcome } }));

  await page.goto(`${app.url}/?status=all`);
  const bar = page.getByRole("region", { name: "Selected files" });
  for (const [answer, toast] of [
    ["started", "Started 1 translation"],
    ["joined", "Added 1 translation to this run"],
    ["running", "1 translation is already in this run"],
    ["waiting", "1 translation starts once the queue stops waiting"],
  ]) {
    outcome = answer;
    await page.getByRole("checkbox", { name: "Select Run toast example.srt" }).check();
    await bar.getByRole("button", { name: "Run", exact: true }).click();
    await expect(page.getByText(toast, { exact: true })).toBeVisible();
    await expect(bar).toBeHidden();
  }
});

test("holding Enter on a button whose request answers quickly sends it once; a press, Space and a click each send it", async ({
  page,
  app,
}) => {
  const id = await app.enqueue("Held Enter example.srt");
  await expect.poll(app.heldCalls).toBeGreaterThan(0);
  expect((await fetch(`${app.url}/api/queue/stop`, { method: "POST" })).ok).toBe(true);
  await expect.poll(async () => (await app.jobs()).find((job) => job.id === id)?.status).toBe("pending");
  let starts = 0;
  await page.route("**/api/queue/start", async (route) => {
    starts++;
    await delay(20);
    await route.fulfill({ json: { ok: true, outcome: "waiting" } });
  });

  await page.goto(`${app.url}/?status=all`);
  const runAll = page.getByRole("button", { name: "▶ Run All" });
  await runAll.focus();
  await page.keyboard.down("Enter");
  for (let repeat = 0; repeat < 10; repeat++) {
    await delay(50);
    await page.keyboard.down("Enter");
  }
  await page.keyboard.up("Enter");
  await delay(300);
  expect(starts, "a held Enter").toBe(1);

  for (const [press, sent] of [
    [() => page.keyboard.press("Enter"), "a fresh Enter"],
    [() => page.keyboard.press("Space"), "Space"],
    [() => runAll.click(), "a click"],
  ] as const) {
    const before = starts;
    await expect(runAll).not.toHaveAttribute("aria-disabled");
    await press();
    await expect.poll(() => starts, { message: sent }).toBe(before + 1);
  }
});

test("a selection ends when the list shown changes, and coming back to that list finds nothing picked", async ({
  page,
  app,
}) => {
  await app.enqueue("Queued example.srt");
  for (const name of ["Picked one.srt", "Picked two.srt"]) app.addSubtitle(name);
  await page.goto(`${app.url}/?status=all`);
  const bar = page.getByRole("region", { name: "Selected files" });
  const chip = (name: RegExp) => page.getByRole("group", { name: "Filter by status" }).getByRole("button", { name });
  const checked = page.locator("main input[type=checkbox]:checked");

  await page.getByRole("checkbox", { name: "Select Picked one.srt" }).check();
  await page.getByRole("checkbox", { name: "Select Picked two.srt" }).check();
  await expect(bar).toContainText("2 files selected");
  await chip(/^In queue/).click();
  await expect(bar).toBeHidden();
  await chip(/^All/).click();
  await expect(page.getByRole("checkbox", { name: "Select Picked one.srt" })).toBeVisible();
  await expect(checked).toHaveCount(0);
  await expect(bar).toBeHidden();

  await page.getByRole("checkbox", { name: "Select Picked one.srt" }).check();
  await page.getByRole("searchbox").fill("Picked");
  await expect(bar).toBeHidden();
  await page.getByRole("searchbox").fill("");
  await expect(page.getByRole("checkbox", { name: "Select Picked two.srt" })).toBeVisible();
  await expect(checked).toHaveCount(0);
});

test("a picked file that leaves the list unpicks, and comes back unpicked with its new job", async ({ page, app }) => {
  const api = (route: string) => fetch(`${app.url}/api${route}`, { method: "POST" });
  const leaving = await app.enqueue("Leaves the list.srt");
  await expect.poll(app.heldCalls).toBeGreaterThan(0);
  await app.enqueue("Stays in the list.srt");
  await page.goto(`${app.url}/?status=queue`);
  const bar = page.getByRole("region", { name: "Selected files" });
  const picked = page.getByRole("checkbox", { name: "Select Leaves the list.srt" });
  await picked.check();
  await expect(bar).toContainText("1 file selected");

  expect((await api(`/jobs/${leaving}/cancel`)).ok).toBe(true);
  await expect(picked).toHaveCount(0);
  await expect(bar).toBeHidden();

  expect((await api(`/jobs/${leaving}/retry`)).ok).toBe(true);
  expect((await api("/queue/stop")).ok).toBe(true);
  await expect(picked).toBeVisible();
  await expect(picked).not.toBeChecked();
  await expect(bar).toBeHidden();
});

test("when the selection bar closes under the keyboard, focus moves to the file list and the clearing is announced", async ({
  page,
  app,
}) => {
  await app.enqueue("Focus running.srt");
  await expect.poll(app.heldCalls).toBeGreaterThan(0);
  await app.enqueue("Focus waiting.srt");
  await page.goto(`${app.url}/?status=all`);
  const bar = page.getByRole("region", { name: "Selected files" });
  const list = page.getByRole("group", { name: "Files" });
  const pick = async () => {
    await page.getByRole("checkbox", { name: "Select Focus waiting.srt" }).focus();
    await page.keyboard.press("Space");
    await expect(bar).toContainText("1 file selected");
  };

  await pick();
  const live = await page.locator("[aria-live]", { hasText: "1 file selected" }).elementHandle();
  await bar.getByRole("button", { name: "Clear selection" }).focus();
  await page.keyboard.press("Enter");
  await expect(bar).toBeHidden();
  await expect(list).toBeFocused();
  expect(await live?.evaluate((node) => [node.isConnected, node.textContent])).toEqual([true, "Selection cleared"]);

  // A busy server answers late, so the button is still waiting when the browser would move focus off it.
  const answerLate = (route: string) =>
    page.route(`**/api/jobs/${route}`, async (request) => {
      await delay(400);
      await request.continue();
    });
  await answerLate("run-next");
  await answerLate("delete-selected");

  await pick();
  await bar.getByRole("button", { name: "Run next" }).focus();
  await page.keyboard.press("Enter");
  await expect(bar).toBeHidden();
  await expect(list).toBeFocused();

  await pick();
  await bar.getByRole("checkbox").focus();
  await page.keyboard.press("Space");
  await expect(bar).toContainText("2 files selected");
  await page.keyboard.press("Space");
  await expect(bar).toBeHidden();
  await expect(list).toBeFocused();

  await pick();
  await bar.getByRole("button", { name: /^Remove/ }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(bar).toBeHidden();
  await expect(list).toBeFocused();
});

test("at tablet width a folder's settings each sit on one line above its files", async ({ page, app }) => {
  for (let index = 1; index <= 3; index++) app.addSubtitle(`Serenity/Season 1/Serenity example ${index}.srt`);
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.addInitScript(() => localStorage.setItem("subsmelt_setup_dismissed", "1"));
  await page.goto(`${app.url}/?folder=Serenity&status=all`);
  await expect(page.getByRole("button", { name: /Serenity example 1\.srt/ })).toBeVisible();
  const tags = page.getByRole("list", { name: "Folder settings" }).getByRole("listitem");
  await expect(tags.first()).toBeVisible();
  // A tag is one 16px line of text in 4px of padding above and below.
  for (const tag of await tags.all()) {
    const text = await tag.innerText();
    expect((await tag.boundingBox())?.height ?? 0, text).toBeLessThanOrEqual(24);
  }
});

test("a YouTube download folder inside another folder sits under it with its whole name beside its error dot", async ({
  page,
  app,
}) => {
  const saved = await fetch(`${app.url}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ youtube_download_dir: "Downloads/YouTube" }),
  });
  expect(saved.ok).toBe(true);
  app.addSubtitle("Downloads/Sibling/Other talk.srt");
  app.addSubtitle("Downloads/YouTube/AI/Failed talk.srt");
  const failed = await app.enqueue("Downloads/YouTube/AI/Failed talk.srt");
  await expect.poll(app.heldCalls).toBeGreaterThan(0);
  expect((await fetch(`${app.url}/api/jobs/${failed}/cancel`, { method: "POST" })).ok).toBe(true);

  await page.goto(`${app.url}/?status=all`);
  const folders = page.getByRole("navigation", { name: "Folders" });
  const entries = async () => (await folders.innerText()).split(/\s*\n\s*/).join(" ");
  await expect.poll(entries).toBe("All files 1 error 2 FOLDERS Downloads 1 error 2");

  await folders.getByRole("button", { name: "Open Downloads" }).click();
  await expect
    .poll(entries)
    .toBe("All files 1 error 2 FOLDERS Downloads 1 error 2 Sibling 1 YouTube downloads 1 error 1");
  const label = folders.getByText("YouTube downloads", { exact: true });
  expect(await label.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
});

test("Clear finished names the folder it clears in its dialog", async ({ page, app }) => {
  app.addSubtitle("Serenity/Clear example.srt");
  const id = await app.enqueue("Serenity/Clear example.srt");
  await expect.poll(app.heldCalls).toBeGreaterThan(0);
  expect((await fetch(`${app.url}/api/queue/stop`, { method: "POST" })).ok).toBe(true);
  await expect.poll(async () => (await app.jobs()).find((job) => job.id === id)?.status).toBe("pending");
  await app.stop();
  app.completeWhileStopped(id);
  await app.start();

  for (const [path, scope] of [
    ["/?folder=Serenity&status=all", "Clear finished jobs in Serenity"],
    ["/?status=all", "Clear finished jobs in the whole library"],
  ]) {
    await page.goto(`${app.url}${path}`);
    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Clear finished" }).click();
    await expect(page.getByRole("dialog")).toContainText(scope);
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  }
});

test("an unknown API path answers a JSON 404, while an unknown page still opens the app", async ({ app }) => {
  for (const method of ["GET", "POST"]) {
    const res = await fetch(`${app.url}/api/no-such-route`, { method });
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(typeof (await res.json()).error).toBe("string");
  }
  const page = await fetch(`${app.url}/no-such-page`);
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toMatch(/^text\/html/);
});

test("Translate on a finished translation deleted from the YouTube folder queues it again, and it runs", async ({
  page,
  app,
}) => {
  const saved = await fetch(`${app.url}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ youtube_download_dir: "YouTube" }),
  });
  expect(saved.ok).toBe(true);
  app.addSubtitle("YouTube/AI/Deleted translation.srt");
  const id = await app.enqueue("YouTube/AI/Deleted translation.srt");
  expect((await fetch(`${app.url}/api/queue/stop`, { method: "POST" })).ok).toBe(true);
  await expect.poll(async () => (await app.jobs()).find((job) => job.id === id)?.status).toBe("pending");
  await app.stop();
  app.completeWhileStopped(id);
  await app.start();
  const callsBefore = app.heldCalls();

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${app.url}/?status=all`);
  await page
    .getByRole("button", { name: /Deleted translation\.srt/ })
    .first()
    .click();
  await page.getByRole("button", { name: "Translate", exact: true }).click();

  await expect(page.getByText("Queued translation to French")).toBeVisible();
  expect((await app.jobs()).find((job) => job.id === id)?.status).toMatch(/^(pending|translating)$/);
  expect((await fetch(`${app.url}/api/queue/start`, { method: "POST" })).ok).toBe(true);
  await expect.poll(app.heldCalls).toBeGreaterThan(callsBefore);
});
