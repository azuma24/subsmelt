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
    const nativeTab = page.getByRole("tab", { name: "SubSmelt backend" });
    const scribeTab = page.getByRole("tab", { name: "ScribeCrate" });
    const url = page.getByLabel("Backend URL", { exact: true });
    const key = page.getByLabel("Backend token", { exact: true });
    const testServer = page.getByRole("button", { name: "Test speech-to-text" });
    const activate = page.getByRole("button", { name: "Use ScribeCrate" });
    await expect(url).toHaveValue(native.url);
    const saves = recordSaves(page);
    await nativeTab.press("ArrowRight");
    await expect(scribeTab).toBeFocused();
    await expect(page.getByRole("tabpanel", { name: "ScribeCrate" })).toBeVisible();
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
    await expect(page.getByRole("tablist", { name: "Transcription service" })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await nativeTab.click();
    await expect(url).toHaveValue(native.url);
    await expect(beam).toHaveCount(0);
    await testServer.click();
    await expect(page.getByText("Speech-to-text backend is reachable.").first()).toBeVisible();
    expect(native.hits).toEqual(["/health?model=small Bearer native-secret"]);
    expect((await app.settings()).transcription_backend_url).toBe(scribe.url);
    await page.getByRole("button", { name: "Use SubSmelt backend" }).click();
    await expect.poll(async () => (await app.settings()).transcription_backend_url).toBe(native.url);
    await scribeTab.click();
    await expect(url).toHaveValue(scribe.url);
  } finally {
    await native.close();
    await scribe.close();
  }
});

test("a failed activation keeps the saved service visible until retry succeeds", async ({ app, page }) => {
  expect((await post(app, { transcription_enabled: "0", scribecrate_backend_url: "http://scribe.test:9000" })).ok).toBe(
    true,
  );
  await page.goto(`${app.url}/settings?section=stt`);
  await page.getByRole("tab", { name: "ScribeCrate" }).click();
  let failed = false;
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() !== "POST" || failed) return route.fallback();
    failed = true;
    await route.abort("connectionfailed");
  });
  await page.getByRole("button", { name: "Use ScribeCrate" }).click();
  await expect(saveStatus(page, "Couldn't save")).toBeVisible();
  await expect(page.getByText(/Active service.*SubSmelt backend/)).toContainText("SubSmelt backend");
  expect((await app.settings()).transcription_provider).toBe("whisper");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.poll(async () => (await app.settings()).transcription_provider).toBe("scribecrate");
  await expect(page.getByRole("button", { name: "Use ScribeCrate" })).toHaveCount(0);
});
