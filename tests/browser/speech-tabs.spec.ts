import { test, expect } from "./fixtures";
import { post, trapServer, recordSaves, saveStatus } from "./settings-helpers";

test("speech tabs test each saved server independently and activate only on request", async ({ app, page }) => {
  const native = await trapServer();
  const scribe = await trapServer();
  try {
    expect(
      (
        await post(app, {
          transcription_enabled: "0",
          transcription_backend_url: native.url,
          transcription_backend_token: "native-secret",
        })
      ).ok,
    ).toBe(true);
    await page.goto(`${app.url}/settings?section=stt`);
    const nativeTab = page.getByRole("tab", { name: "Subsmelt", exact: true });
    const scribeTab = page.getByRole("tab", { name: "Scribecrate", exact: true });
    const url = page.getByLabel("Backend URL", { exact: true });
    const key = page.getByLabel("Backend token", { exact: true });
    const testServer = page.getByRole("button", { name: "Test speech-to-text" });
    const activate = page.getByRole("button", { name: "Use Scribecrate" });
    const guide = page.getByRole("link", { name: "Scribecrate setup guide" });
    await expect(page.getByRole("heading", { name: "Speech to Text Backend" })).toBeVisible();
    await expect(guide).toHaveCount(0);
    await expect(url).toHaveValue(native.url);
    const saves = recordSaves(page);
    await nativeTab.press("ArrowRight");
    await expect(scribeTab).toBeFocused();
    expect(await nativeTab.evaluate((tab) => tab.clientWidth)).toBe(await scribeTab.evaluate((tab) => tab.clientWidth));
    await expect(page.getByRole("tabpanel", { name: "Scribecrate", exact: true })).toBeVisible();
    await expect(guide).toBeVisible();
    await expect(guide).toHaveAttribute("href", "https://github.com/hwdsl2/scribecrate#quick-start");
    await expect(guide).toHaveAttribute("target", "_blank");
    await expect(url).toHaveValue("");
    await expect(activate).toBeDisabled();
    expect(saves).toEqual([]);
    await url.fill(scribe.url);
    await key.fill("scribe-secret");
    await key.press("Tab");
    await expect(activate).toBeEnabled();
    expect(scribe.hits).toEqual([]);
    await testServer.click();
    await expect(page.getByText("trap-model", { exact: true })).toBeVisible();
    expect(scribe.hits).toEqual(["/v1/models Bearer scribe-secret"]);
    expect((await app.settings()).transcription_backend_url).toBe(native.url);
    expect(native.hits).toEqual([]);
    const beam = page.getByLabel("Beam size", { exact: true });
    await beam.fill("101");
    await beam.press("Tab");
    await expect(beam).toHaveAttribute("aria-invalid", "true");
    await beam.fill("7");
    await page.getByLabel("Temperature", { exact: true }).fill("0.3");
    await page.getByLabel("Initial prompt", { exact: true }).fill("Taipei");
    await page.getByRole("checkbox", { name: /Word timestamps/ }).check();
    await expect.poll(async () => (await app.settings()).scribecrate_word_timestamps).toBe("1");
    expect(await app.settings()).toMatchObject({
      transcription_provider: "whisper",
      scribecrate_beam_size: "7",
      scribecrate_temperature: "0.3",
      scribecrate_initial_prompt: "Taipei",
    });
    await activate.click();
    await expect.poll(async () => (await app.settings()).transcription_backend_url).toBe(scribe.url);
    await page.reload();
    await expect(scribeTab).toHaveAttribute("aria-selected", "true");
    await expect(beam).toHaveValue("7");
    await expect(key).toHaveValue("");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(guide).toBeVisible();
    await expect(page.getByRole("tablist", { name: "Speech to Text Backend" })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await nativeTab.click();
    await expect(url).toHaveValue(native.url);
    await expect(beam).toHaveCount(0);
    await testServer.click();
    await expect(page.getByText("Speech-to-text backend is reachable.").first()).toBeVisible();
    expect(native.hits).toEqual(["/health?model=small Bearer native-secret"]);
    expect((await app.settings()).transcription_backend_url).toBe(scribe.url);
    await page.getByRole("button", { name: "Use Subsmelt" }).click();
    await expect.poll(async () => (await app.settings()).transcription_backend_url).toBe(native.url);
    await scribeTab.click();
    await expect(url).toHaveValue(scribe.url);
  } finally {
    await native.close();
    await scribe.close();
  }
});

test("a stale tab cannot show another ScribeCrate server's model or replace its token", async ({ app, page }) => {
  const next = await trapServer();
  const original = "http://original.test:9000";
  try {
    expect((await post(app, { transcription_enabled: "0", scribecrate_backend_url: original })).ok).toBe(true);
    await page.goto(`${app.url}/settings?section=stt`);
    await page.getByRole("tab", { name: "Scribecrate", exact: true }).click();
    const url = page.getByLabel("Backend URL", { exact: true });
    await expect(url).toHaveValue(original);
    expect((await post(app, { scribecrate_backend_url: next.url, scribecrate_backend_token: "new-secret" })).ok).toBe(
      true,
    );
    const probe = page.waitForRequest("**/api/transcribe/health?*");
    await page.getByRole("button", { name: "Test speech-to-text" }).click();
    expect(new URL((await probe).url()).search).toBe("?provider=scribecrate");
    await expect(page.getByText(/Reload Settings and test the connection/)).toBeVisible();
    await expect(page.getByText("trap-model", { exact: true })).toHaveCount(0);
    const key = page.getByLabel("Backend token", { exact: true });
    await key.fill("secret-for-original");
    await key.press("Tab");
    await expect(page.getByRole("alert").filter({ hasText: "Reload Settings and check the server" })).toBeVisible();
    // An unrelated save refreshes Settings. A retry must still be bound to the original server.
    await page.getByRole("combobox", { name: "Language", exact: true }).selectOption("ja");
    await expect(url).toHaveValue(next.url);
    const retry = page.waitForResponse(
      (res) => res.url().endsWith("/api/settings") && res.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    expect((await retry).status()).toBe(400);
    await fetch(`${app.url}/api/transcribe/health?provider=scribecrate`);
    expect(next.hits).toEqual(["/v1/models Bearer new-secret", "/v1/models Bearer new-secret"]);
  } finally {
    await next.close();
  }
});

test("a token being typed stays bound to its server across a settings refetch", async ({ app, page }) => {
  const next = await trapServer();
  try {
    const original = "http://original.test:9000";
    expect((await post(app, { transcription_enabled: "0", scribecrate_backend_url: original })).ok).toBe(true);
    await page.goto(`${app.url}/settings?section=stt`);
    await page.getByRole("tab", { name: "Scribecrate", exact: true }).click();
    const key = page.getByLabel("Backend token", { exact: true });
    const url = page.getByLabel("Backend URL", { exact: true });
    await expect(url).toHaveValue(original);
    await key.fill("secret-for-original");
    expect((await post(app, { scribecrate_backend_url: next.url, scribecrate_backend_token: "new-secret" })).ok).toBe(
      true,
    );
    expect((await fetch(`${app.url}/api/scan`, { method: "POST" })).ok).toBe(true);
    await expect(url).toHaveValue(next.url);
    await expect(key).toBeFocused();
    await key.press("Tab");
    await expect(page.getByRole("alert").filter({ hasText: "Reload Settings and check the server" })).toBeVisible();
    await fetch(`${app.url}/api/transcribe/health?provider=scribecrate`);
    expect(next.hits).toEqual(["/v1/models Bearer new-secret"]);
  } finally {
    await next.close();
  }
});

test("a failed activation keeps the saved service visible until retry succeeds", async ({ app, page }) => {
  expect((await post(app, { transcription_enabled: "0", scribecrate_backend_url: "http://scribe.test:9000" })).ok).toBe(
    true,
  );
  await page.goto(`${app.url}/settings?section=stt`);
  await page.getByRole("tab", { name: "Scribecrate", exact: true }).click();
  let failed = false;
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() !== "POST" || failed) return route.fallback();
    failed = true;
    await route.abort("connectionfailed");
  });
  await page.getByRole("button", { name: "Use Scribecrate" }).click();
  await expect(saveStatus(page, "Couldn't save")).toBeVisible();
  await expect(page.getByText(/Active service.*Subsmelt/)).toContainText("Subsmelt");
  expect((await app.settings()).transcription_provider).toBe("whisper");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.poll(async () => (await app.settings()).transcription_provider).toBe("scribecrate");
  await expect(page.getByRole("button", { name: "Use Scribecrate" })).toHaveCount(0);
});

test("Lemonade is saved, tested and activated from its own tab", async ({ app, page }) => {
  const native = await trapServer();
  const lemonade = await trapServer([
    { id: "Whisper-Large-v3", recipe: "whispercpp", size: 3.1, downloaded: true, labels: ["transcription"] },
    { id: "Whisper-Small", recipe: "whispercpp", size: 0.488, downloaded: false, labels: ["transcription"] },
  ]);
  try {
    expect((await post(app, { transcription_enabled: "0", transcription_backend_url: native.url })).ok).toBe(true);
    await page.goto(`${app.url}/settings?section=stt`);
    await page.getByRole("tab", { name: "Lemonade", exact: true }).click();
    const activate = page.getByRole("button", { name: "Use Lemonade" });
    const model = page.getByRole("combobox", { name: "Model", exact: true });
    await expect(activate).toBeDisabled();
    await page.getByLabel("Backend URL", { exact: true }).fill(lemonade.url);
    await page.getByLabel("Backend URL", { exact: true }).press("Tab");
    await expect(activate).toBeEnabled();
    await page.getByRole("button", { name: "Test speech-to-text" }).click();
    await expect(model.getByRole("option")).toHaveText([
      "Whisper-Small (0.49 GB, not downloaded)",
      "Whisper-Large-v3 (3.1 GB)",
    ]);
    await expect(model).toHaveValue("Whisper-Large-v3");
    expect(lemonade.hits).toEqual(["/v1/models?show_all=true "]);
    await expect(page.getByRole("button", { name: "Download", exact: true })).toHaveCount(0);
    await model.selectOption("Whisper-Small");
    await expect(page.getByText("Lemonade downloads this model the first time you use it")).toBeVisible();
    await expect.poll(async () => (await app.settings()).lemonade_model).toBe("Whisper-Small");
    expect((await app.settings()).transcription_backend_url).toBe(native.url);
    await activate.click();
    await expect.poll(async () => (await app.settings()).transcription_backend_url).toBe(lemonade.url);
    await expect(page.getByRole("checkbox", { name: /Upload audio only/ })).toHaveCount(0);
    for (const width of [375, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
        .toBe(true);
    }
    expect(native.hits).toEqual([]);
  } finally {
    await native.close();
    await lemonade.close();
  }
});

test("a Lemonade model downloads with progress, survives a reload and can be cancelled", async ({ app, page }) => {
  const model = {
    id: "Whisper-Large-v3",
    recipe: "whispercpp",
    size: 3.1,
    downloaded: false,
    labels: ["transcription"],
  };
  const job = {
    id: "model:Whisper-Large-v3",
    model_name: "Whisper-Large-v3",
    status: "downloading",
    running: true,
    cumulative_bytes_downloaded: 1.2e9,
    total_download_size: 3e9,
  };
  let jobs: object[] = [];
  const lemonade = await trapServer([model], (url) => {
    if (url === "/v1/pull") jobs = [job];
    if (url === "/v1/downloads/control") jobs = [{ ...job, status: "cancelled", running: false }];
    return url === "/v1/downloads" ? jobs : undefined;
  });
  try {
    await post(app, {
      transcription_enabled: "1",
      transcription_provider: "lemonade",
      lemonade_backend_url: lemonade.url,
    });
    await page.goto(`${app.url}/settings?section=stt`);
    const start = page.getByRole("button", { name: "Download", exact: true });
    const cancel = page.getByRole("button", { name: "Cancel", exact: true });
    const bar = page.getByRole("progressbar");
    await start.click();
    await expect(bar).toHaveAttribute("aria-valuenow", "40");
    await expect(page.getByText("1.2 / 3.0 GB")).toBeVisible();
    for (const width of [375, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await page.reload();
      await expect(bar).toHaveAttribute("aria-valuenow", "40");
      if (process.env.SPEECH_SHOTS) {
        await cancel.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${process.env.SPEECH_SHOTS}/dl-${width}.png` });
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect((await cancel.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
    await cancel.click();
    await expect(page.getByText("Download cancelled")).toBeVisible();

    jobs = [{ ...job, status: "error", running: false }];
    await page.reload();
    await expect(page.getByText("Download failed. Check Lemonade's internet connection")).toBeVisible();
    if (process.env.SPEECH_SHOTS) await page.screenshot({ path: `${process.env.SPEECH_SHOTS}/dl-failed.png` });

    await start.click();
    await expect(bar).toBeVisible();
    model.downloaded = true;
    jobs = [{ ...job, status: "completed", running: false }];
    await expect(page.getByRole("combobox", { name: "Model", exact: true }).getByRole("option")).toHaveText([
      "Whisper-Large-v3 (3.1 GB)",
    ]);
    await expect(start).toHaveCount(0);
    await expect(bar).toHaveCount(0);
  } finally {
    await lemonade.close();
  }
});

test("the services can be compared at every width", async ({ app, page }) => {
  for (const width of [375, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${app.url}/settings?section=stt`);
    await page.getByRole("button", { name: "Compare the services" }).click();
    const table = page.getByRole("table", { name: "Compare the services" });
    await expect(table.getByRole("columnheader")).toHaveText(["Subsmelt", "Scribecrate", "Lemonade"]);
    await expect(table.getByRole("row", { name: /^Traditional Chinese/ }).getByRole("cell")).toHaveText([
      "Yes",
      "No",
      "Partly",
    ]);
    if (process.env.SPEECH_SHOTS) await page.screenshot({ path: `${process.env.SPEECH_SHOTS}/cmp-${width}.png` });
    const fits = await table.evaluate((node) => node.parentElement!.scrollWidth <= node.parentElement!.clientWidth);
    expect(fits).toBe(true);
  }
});
