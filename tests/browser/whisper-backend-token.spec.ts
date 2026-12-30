import { setTimeout as delay } from "node:timers/promises";
import { test, expect } from "./fixtures";
import { post, recordSaves, saveStatus, trapServer } from "./settings-helpers";

test("a new backend URL and its token that fail to save, then a reload, ask first and keep the old backend's token there", async ({
  page,
  app,
}) => {
  const old = await trapServer();
  const next = await trapServer();
  try {
    expect((await post(app, { transcription_enabled: "1", transcription_backend_url: old.url })).ok).toBe(true);
    expect((await post(app, { transcription_backend_token: "token-for-old" })).ok).toBe(true);
    await page.goto(`${app.url}/settings?section=stt`);
    const saves = recordSaves(page);
    const url = page.getByLabel("Backend URL", { exact: true });
    await expect(url).toHaveValue(old.url);
    await url.fill(next.url);
    await url.press("Tab");
    const token = page.getByLabel(/token/i).first();
    await token.fill("token-for-next");
    let failed = false;
    await page.route("**/api/settings", async (route) => {
      if (route.request().method() !== "POST" || failed) return route.fallback();
      failed = true;
      await route.abort("connectionfailed");
    });
    await token.press("Enter");
    await expect(saveStatus(page, "Couldn't save")).toBeVisible();
    const dialogs: string[] = [];
    page.on("dialog", (dialog) => {
      dialogs.push(dialog.type());
      void dialog.accept();
    });
    await page.reload();
    await expect(url).toHaveValue(old.url);
    expect(dialogs).toEqual(["beforeunload"]);
    expect(saves.filter((body) => "whisper_backend_token" in body && body.whisper_backend_url !== next.url)).toEqual(
      [],
    );
    expect((await app.settings()).transcription_backend_url).toBe(old.url);
    await fetch(`${app.url}/api/transcribe/health`);
    expect(old.hits.filter((hit) => !hit.endsWith("Bearer token-for-old"))).toEqual([]);
    expect(old.hits.length).toBeGreaterThan(0);
    expect(next.hits).toEqual([]);
  } finally {
    await old.close();
    await next.close();
  }
});

async function savedBackend(app: Parameters<typeof post>[0], url: string) {
  expect((await post(app, { transcription_enabled: "1", transcription_backend_url: url })).ok).toBe(true);
  expect((await post(app, { transcription_backend_token: "token-for-old" })).ok).toBe(true);
}

test("a backend URL on another server waits for its token while other settings save, then Save sends both at once", async ({
  page,
  app,
}) => {
  const old = await trapServer();
  const next = await trapServer();
  try {
    await savedBackend(app, old.url);
    await page.goto(`${app.url}/settings?section=stt`);
    const saves = recordSaves(page);
    const url = page.getByLabel("Backend URL", { exact: true });
    await url.fill(next.url);
    await url.press("Tab");
    const prompt = page.getByLabel("Enter the token for the new backend");
    await expect(prompt).toBeVisible();
    await page.getByRole("combobox", { name: "Language", exact: true }).selectOption("ja");
    await expect.poll(async () => (await app.settings()).transcription_language).toBe("ja");
    await page.getByRole("button", { name: "Test speech-to-text" }).click();
    await expect(page.getByText("Save the new backend URL first.").first()).toBeVisible();
    expect(saves).toEqual([{ transcription_language: "ja" }]);
    await prompt.fill("token-for-next");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(async () => (await app.settings()).transcription_backend_url).toBe(next.url);
    expect(saves.slice(1)).toEqual([
      {
        whisper_backend_url: next.url,
        whisper_backend_token: "token-for-next",
        _speech_token_urls: { whisper_backend_token: next.url },
      },
    ]);
    await fetch(`${app.url}/api/transcribe/health`);
    expect(next.hits.filter((hit) => !hit.endsWith("Bearer token-for-next"))).toEqual([]);
    expect(next.hits.length).toBeGreaterThan(0);
    expect(old.hits.filter((hit) => hit.includes("token-for-next"))).toEqual([]);
  } finally {
    await old.close();
    await next.close();
  }
});

test("Cancel or Escape while a new backend URL waits for its token puts the saved URL back and sends nothing", async ({
  page,
  app,
}) => {
  const old = await trapServer();
  try {
    await savedBackend(app, old.url);
    await page.goto(`${app.url}/settings?section=stt`);
    const saves = recordSaves(page);
    const url = page.getByLabel("Backend URL", { exact: true });
    const prompt = page.getByLabel("Enter the token for the new backend");
    await url.fill("http://127.0.0.9:9");
    await url.press("Tab");
    await expect(prompt).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(url).toHaveValue(old.url);
    await expect(prompt).toBeHidden();
    await url.fill("http://127.0.0.9:9");
    await url.press("Tab");
    await expect(prompt).toBeVisible();
    await url.focus();
    await url.press("Escape");
    await expect(url).toHaveValue(old.url);
    await expect(prompt).toBeHidden();
    await url.press("Tab");
    await delay(800);
    expect(saves).toEqual([]);
    expect((await app.settings()).transcription_backend_url).toBe(old.url);
  } finally {
    await old.close();
  }
});

test("a token or a same-server URL edit saves at once, and Back while a new server waits says it was not saved", async ({
  page,
  app,
}) => {
  const old = await trapServer();
  try {
    await savedBackend(app, old.url);
    await page.goto(`${app.url}/settings?section=stt`);
    const saves = recordSaves(page);
    const token = page.getByLabel("Backend token", { exact: true });
    await token.fill("token-renewed");
    await token.press("Tab");
    await expect(saveStatus(page, "Saved")).toBeVisible();
    const url = page.getByLabel("Backend URL", { exact: true });
    await url.fill(`${old.url}/`);
    await url.press("Tab");
    await expect.poll(async () => (await app.settings()).transcription_backend_url).toBe(`${old.url}/`);
    expect(saves).toEqual([
      { whisper_backend_token: "token-renewed", _speech_token_urls: { whisper_backend_token: old.url } },
      { whisper_backend_url: `${old.url}/` },
    ]);
    await url.fill("http://127.0.0.9:9");
    await url.press("Tab");
    await expect(page.getByLabel("Enter the token for the new backend")).toBeVisible();
    await page
      .getByRole("link", { name: /Translation Engine/ })
      .first()
      .click();
    await expect(page.getByText("The new backend URL was not saved, because it waits for its token.")).toBeVisible();
    await delay(500);
    expect(saves).toHaveLength(2);
  } finally {
    await old.close();
  }
});

test("the saved token never shows in its field, typing there replaces it, and Remove token clears it", async ({
  page,
  app,
}) => {
  const old = await trapServer();
  try {
    await savedBackend(app, old.url);
    await page.goto(`${app.url}/settings?section=stt`);
    const saves = recordSaves(page);
    const token = page.getByLabel("Backend token", { exact: true });
    await expect(token).toHaveAttribute("placeholder", "••••••••");
    await expect(token).toHaveValue("");
    await token.click();
    await token.press("End");
    await token.pressSequentially("token-renewed");
    await token.press("Tab");
    const expected = { whisper_backend_token: old.url };
    await expect.poll(() => saves).toEqual([{ whisper_backend_token: "token-renewed", _speech_token_urls: expected }]);
    await expect(saveStatus(page, "Saved")).toBeVisible();

    await page.reload();
    await page.getByRole("button", { name: "Remove token" }).click();
    await expect.poll(() => saves.slice(1)).toEqual([{ whisper_backend_token: "", _speech_token_urls: expected }]);
    await expect(page.getByRole("button", { name: "Remove token" })).toBeHidden();
    await expect.poll(async () => (await app.settings()).transcription_backend_token).toBe("");
    await expect(token).toHaveAttribute("placeholder", "");
  } finally {
    await old.close();
  }
});
