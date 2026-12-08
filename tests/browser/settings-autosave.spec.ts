import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { test, expect } from "./fixtures";
import { correctionRules, post, recordSaves, saveStatus, seedRule, trapServer, type App } from "./settings-helpers";

const connections = async (app: App) =>
  JSON.parse((await app.settings()).llm_connections) as { label: string; endpoint: string; apiKey: string }[];

async function seedKeyedConnections(app: App) {
  const [first] = await connections(app);
  const list = [
    { ...first, apiKey: "browser-secret" },
    {
      id: "paid",
      label: "Paid cloud",
      provider: "openai",
      apiKey: "paid-secret",
      model: "paid-model",
      endpoint: "",
      enabled: true,
      order: 1,
    },
  ];
  expect((await post(app, { llm_connections: JSON.stringify(list) })).ok).toBe(true);
}

test("removing a connection asks first, names it and its saved key, and keeps it on Cancel", async ({ page, app }) => {
  await seedKeyedConnections(app);
  await page.goto(`${app.url}/settings?section=llm`);
  await expect(page.getByText("Paid cloud").first()).toBeVisible();
  const removePaid = async () => {
    await page.getByRole("button", { name: "Row actions" }).nth(1).click();
    await page.getByRole("menuitem", { name: "Remove" }).click();
  };
  const dialog = page.getByRole("dialog");

  await removePaid();
  await expect(dialog).toContainText("Paid cloud");
  await expect(dialog).toContainText(/saved API key/);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  expect((await connections(app)).map((connection) => connection.label)).toEqual(["Browser connection", "Paid cloud"]);

  await removePaid();
  await dialog.getByRole("button", { name: "Remove" }).click();
  await expect
    .poll(async () => (await connections(app)).map((connection) => connection.label))
    .toEqual(["Browser connection"]);
});

test("a number out of range does not hold back another field, and keeps its edit and reason", async ({ page, app }) => {
  const parallelBefore = (await app.settings()).parallel_chunks;
  await page.goto(`${app.url}/settings?section=engine`);
  await page.getByRole("button", { name: "Advanced" }).click();
  const parallelChunks = page.getByLabel("Parallel Chunks", { exact: true });
  await parallelChunks.fill("33");
  await parallelChunks.press("Tab");
  await expect(saveStatus(page, "Couldn't save")).toBeVisible();

  const contextWindow = page.getByLabel("Context Window", { exact: true });
  await contextWindow.fill("50");
  await contextWindow.press("Tab");
  await expect.poll(async () => (await app.settings()).context_window).toBe("50");
  await expect(parallelChunks).toHaveValue("33");
  expect((await app.settings()).parallel_chunks).toBe(parallelBefore);
  const reason = page.locator("header").getByRole("alert");
  await expect(reason).toContainText("Parallel Chunks");
  await expect(reason).toContainText(/from 1 to 32/);
});

test("Transcript Cleanup starts off, and turning it on saves at once and stays on after a reload", async ({
  page,
  app,
}) => {
  expect((await app.settings()).transcript_cleanup).toBe("0");
  await page.goto(`${app.url}/settings?section=engine`);
  await page.getByRole("button", { name: "Advanced" }).click();
  const toggle = page.getByRole("checkbox", { name: /Transcript Cleanup/ });
  await expect(toggle).not.toBeChecked();

  await toggle.check();
  await expect.poll(async () => (await app.settings()).transcript_cleanup).toBe("1");
  await page.reload();
  await page.getByRole("button", { name: "Advanced" }).click();
  await expect(page.getByRole("checkbox", { name: /Transcript Cleanup/ })).toBeChecked();
});

test("leaving Settings with a refused edit says it was not saved", async ({ page, app }) => {
  await page.goto(`${app.url}/settings?section=engine`);
  await page.getByRole("button", { name: "Advanced" }).click();
  const parallelChunks = page.getByLabel("Parallel Chunks", { exact: true });
  await parallelChunks.fill("33");
  await parallelChunks.press("Tab");
  await expect(saveStatus(page, "Couldn't save")).toBeVisible();
  await page.getByRole("link", { name: "Library" }).first().click();
  await expect(page.getByText(/Save failed: .*Parallel Chunks/)).toBeVisible();
});

test("closing the page while an edit is refused or waits to save asks first", async ({ page, app }) => {
  await page.goto(`${app.url}/settings?section=engine`);
  await page.getByRole("button", { name: "Advanced" }).click();
  const parallelChunks = page.getByLabel("Parallel Chunks", { exact: true });
  await parallelChunks.fill("33");
  await parallelChunks.press("Tab");
  await expect(saveStatus(page, "Couldn't save")).toBeVisible();
  const dialog = page.waitForEvent("dialog");
  await page.close({ runBeforeUnload: true });
  const asked = await dialog;
  expect(asked.type()).toBe("beforeunload");
  await asked.accept();
});

test("turning on Subtitle quality checks under Engine > Advanced saves it at once", async ({ page, app }) => {
  expect((await app.settings()).quality_checks).toBe("0");
  await page.goto(`${app.url}/settings?section=engine`);
  await page.getByRole("button", { name: "Advanced" }).click();
  const toggle = page.getByRole("checkbox", { name: /Subtitle quality checks/ });
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await expect.poll(async () => (await app.settings()).quality_checks).toBe("1");
  await page.reload();
  await page.getByRole("button", { name: "Advanced" }).click();
  await expect(page.getByRole("checkbox", { name: /Subtitle quality checks/ })).toBeChecked();
});

test("the YouTube folder typed with a pause after the slash saves as typed", async ({ page, app }) => {
  await page.goto(`${app.url}/settings?section=youtube`);
  const folder = page.getByLabel("Download folder", { exact: true });
  await folder.fill("");
  await folder.pressSequentially("Videos/", { delay: 30 });
  await delay(1_200);
  await folder.pressSequentially("Sub", { delay: 30 });
  await delay(1_200);
  await expect(folder).toHaveValue("Videos/Sub");
  await folder.press("Tab");
  await expect.poll(async () => (await app.settings()).youtube_download_dir).toBe("Videos/Sub");
  await expect(folder).toHaveValue("Videos/Sub");
});

test("a Whisper URL typed with pauses is saved only when the field is left, and nothing reaches a half-typed host", async ({
  page,
  app,
}) => {
  const hits: string[] = [];
  const trap = http.createServer((request, response) => {
    hits.push(`${request.url} ${request.headers.authorization ?? ""}`);
    response.end("{}");
  });
  let port = 0;
  for (let candidate = 4_100; candidate < 6_500 && !port; candidate++) {
    port = await new Promise<number>((resolve) => {
      trap.once("error", () => resolve(0));
      trap.listen(candidate, "127.0.0.1", () => resolve(candidate));
    });
  }
  expect(port).toBeGreaterThan(0);
  try {
    expect((await post(app, { transcription_backend_token: "whisper-secret" })).ok).toBe(true);
    await page.goto(`${app.url}/settings?section=stt`);
    const saves = recordSaves(page);
    const url = page.getByLabel("Backend URL", { exact: true });
    await url.click();
    await url.pressSequentially("http://127.0.0.1:", { delay: 20 });
    await delay(1_000);
    await url.pressSequentially(String(port), { delay: 20 });
    await delay(2_000);
    expect(saves.filter((body) => "transcription_backend_url" in body)).toEqual([]);
    expect((await app.settings()).transcription_backend_url).toBe("");
    await url.pressSequentially("1", { delay: 20 });
    await url.press("Tab");
    await expect.poll(async () => (await app.settings()).transcription_backend_url).toBe(`http://127.0.0.1:${port}1`);
    expect(saves.map((body) => body.transcription_backend_url).filter(Boolean)).toEqual([`http://127.0.0.1:${port}1`]);
    await delay(1_000);
    expect(hits).toEqual([]);
  } finally {
    trap.closeAllConnections();
    await new Promise<void>((resolve) => trap.close(() => resolve()));
  }
});

test("a number typed with a pause stores only the whole number", async ({ page, app }) => {
  await page.goto(`${app.url}/settings?section=sources`);
  await page.locator("summary", { hasText: "Library watcher" }).click();
  const saves = recordSaves(page);
  const budget = page.getByLabel("Monthly token budget", { exact: true });
  await budget.fill("");
  await budget.pressSequentially("500", { delay: 30 });
  await delay(1_200);
  await budget.pressSequentially("0000", { delay: 30 });
  await budget.press("Enter");
  await expect.poll(async () => (await app.settings()).monthly_token_budget).toBe("5000000");
  expect(saves.map((body) => body.monthly_token_budget).filter((value) => value !== undefined)).toEqual(["5000000"]);
});

test("a refetch does not replace what a focused field shows", async ({ page, app }) => {
  await page.goto(`${app.url}/settings?section=stt`);
  const url = page.getByLabel("Backend URL", { exact: true });
  await url.fill("http://typed.example:8001");
  await delay(1_200);
  expect((await post(app, { transcription_backend_url: "http://elsewhere.example:8001" })).ok).toBe(true);
  const refetched = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/settings" && response.request().method() === "GET",
  );
  expect((await fetch(`${app.url}/api/scan`, { method: "POST" })).ok).toBe(true);
  await refetched;
  await expect(url).toHaveValue("http://typed.example:8001");
  await page.getByRole("checkbox", { name: "Enable speech-to-text" }).focus();
  await expect.poll(async () => (await app.settings()).transcription_backend_url).toBe("http://typed.example:8001");
});

test("a reload with a list name still in its field asks first and sends nothing", async ({ page, app }) => {
  await page.goto(`${app.url}/settings?section=corrections`);
  await page.getByRole("button", { name: "New list" }).click();
  await page.getByRole("combobox", { name: "Add folder…" }).selectOption({ label: "Whole library" });
  await expect(saveStatus(page, "Saved")).toBeVisible();
  const saves = recordSaves(page);
  await page.getByLabel("List name").fill("Renamed before reload");
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.type());
    void dialog.accept();
  });
  await page.reload();
  await expect(page.getByLabel("List name")).toHaveValue("New list");
  expect(dialogs).toEqual(["beforeunload"]);
  expect(saves).toEqual([]);
});

test("a correction edit changed back inside the pause saves nothing", async ({ page, app }) => {
  await page.goto(`${app.url}/settings?section=corrections`);
  await page.getByRole("button", { name: "New list" }).click();
  await page.getByRole("combobox", { name: "Add folder…" }).selectOption({ label: "Whole library" });
  await expect(saveStatus(page, "Saved")).toBeVisible();
  const saves = recordSaves(page);
  const name = page.getByLabel("List name");
  await name.fill("Renamed for a moment");
  await name.fill("New list");
  await delay(1_500);
  expect(saves.filter((body) => body.correction_rule_sets?.includes("Renamed for a moment"))).toEqual([]);
  expect((JSON.parse((await app.settings()).correction_rule_sets) as { name: string }[])[0].name).toBe("New list");
});

test("a keyboard Retry moves focus to the save status, not the page", async ({ page, app }) => {
  await page.goto(`${app.url}/settings?section=stt`);
  let failing = true;
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() === "POST" && failing)
      return route.fulfill({ status: 503, json: { error: "Browser-test save failure" } });
    await route.continue();
  });
  await page.getByRole("checkbox", { name: "Enable speech-to-text" }).check();
  await expect(saveStatus(page, "Couldn't save")).toBeVisible();
  failing = false;
  await page.getByRole("button", { name: "Retry" }).focus();
  await page.keyboard.press("Enter");
  await expect(saveStatus(page, "Saved")).toBeVisible();
  await expect(page.locator("header").getByRole("status")).toBeFocused();
});

const ruleFinds = async (app: App) =>
  (JSON.parse((await app.settings()).correction_rule_sets) as { rules: { find: string }[] }[])[0].rules.map(
    (rule) => rule.find,
  );

test("a typed Whisper URL is saved when the browser Back button leaves Settings", async ({ page, app }) => {
  await page.goto(`${app.url}/`);
  await page.getByRole("link", { name: "Settings" }).first().click();
  await page
    .getByRole("link", { name: /Speech/ })
    .first()
    .click();
  const saves = recordSaves(page);
  await page.getByLabel("Backend URL", { exact: true }).pressSequentially("http://10.0.0.9:8001", { delay: 10 });
  await page.goBack();
  await expect.poll(async () => (await app.settings()).transcription_backend_url).toBe("http://10.0.0.9:8001");
  await delay(800);
  expect(saves.filter((body) => "transcription_backend_url" in body)).toHaveLength(1);
});

test("leaving Settings by a link right after typing a URL sends it once", async ({ page, app }) => {
  await page.goto(`${app.url}/settings?section=stt`);
  const saves = recordSaves(page);
  await page.getByLabel("Backend URL", { exact: true }).pressSequentially("http://10.0.0.9:8001", { delay: 10 });
  await page.getByRole("link", { name: "Library" }).first().click();
  await expect.poll(async () => (await app.settings()).transcription_backend_url).toBe("http://10.0.0.9:8001");
  await delay(800);
  expect(saves.filter((body) => "transcription_backend_url" in body)).toHaveLength(1);
});

test("a correction rule's Find stores nothing at a typing pause, and is saved when focus leaves the rule", async ({
  page,
  app,
}) => {
  const lists = [
    { id: "l1", name: "Names", paths: [""], rules: [{ id: "r1", find: "Sereniti", replace: "Serenity" }] },
  ];
  expect((await post(app, { correction_rule_sets: JSON.stringify(lists) })).ok).toBe(true);
  await page.goto(`${app.url}/settings?section=corrections`);
  const saves = recordSaves(page);
  const find = page.getByLabel("Find", { exact: true }).first();
  await find.press("ControlOrMeta+a");
  await find.pressSequentially("An", { delay: 30 });
  await delay(1_200);
  expect(saves).toEqual([]);
  expect(await ruleFinds(app)).toEqual(["Sereniti"]);
  await find.pressSequentially("Kor", { delay: 30 });
  await page.getByLabel("Wrong word", { exact: true }).focus();
  await expect.poll(() => ruleFinds(app)).toEqual(["AnKor"]);
  expect(saves).toHaveLength(1);
});

test("a correction rule's Find is saved when Back leaves the Corrections section without leaving the field", async ({
  page,
  app,
}) => {
  const lists = [
    { id: "l1", name: "Names", paths: [""], rules: [{ id: "r1", find: "Sereniti", replace: "Serenity" }] },
  ];
  expect((await post(app, { correction_rule_sets: JSON.stringify(lists) })).ok).toBe(true);
  await page.goto(`${app.url}/settings?section=stt`);
  await page
    .getByRole("link", { name: /Corrections/ })
    .first()
    .click();
  const find = page.getByLabel("Find", { exact: true }).first();
  await find.press("ControlOrMeta+a");
  await find.pressSequentially("Anchor", { delay: 10 });
  await page.goBack();
  await expect.poll(() => ruleFinds(app)).toEqual(["Anchor"]);
});

test("a reload while one edit is refused and another waits for its pause asks first and sends neither", async ({
  page,
  app,
}) => {
  const parallelBefore = (await app.settings()).parallel_chunks;
  await page.goto(`${app.url}/settings?section=engine`);
  await page.getByRole("button", { name: "Advanced" }).click();
  const parallelChunks = page.getByLabel("Parallel Chunks", { exact: true });
  await parallelChunks.fill("33");
  await parallelChunks.press("Tab");
  await expect(saveStatus(page, "Couldn't save")).toBeVisible();
  await page
    .getByRole("link", { name: /Translation Engine/ })
    .first()
    .click();
  const saves = recordSaves(page);
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.type());
    void dialog.accept();
  });
  const prompt = page.getByLabel("System Prompt", { exact: true });
  await prompt.fill("Prompt typed just before the reload");
  await page.reload();
  await expect(prompt).toBeVisible();
  expect(await prompt.inputValue()).not.toBe("Prompt typed just before the reload");
  expect(dialogs).toEqual(["beforeunload"]);
  expect(saves).toEqual([]);
  expect((await app.settings()).parallel_chunks).toBe(parallelBefore);
});

test("a new address on a connection with a saved key waits for the key, then saves both in one request", async ({
  page,
  app,
}) => {
  await seedKeyedConnections(app);
  const saved = (await connections(app))[0].endpoint;
  await page.goto(`${app.url}/settings?section=llm`);
  const saves = recordSaves(page);
  const endpoint = page.getByLabel("Endpoint", { exact: true });
  await endpoint.fill("http://127.0.0.2:9/v1");
  await endpoint.press("Enter");
  const key = page.getByLabel("Enter the API key for the new address", { exact: true });
  await expect(key).toBeVisible();
  await delay(800);
  expect(saves).toEqual([]);
  await expect(saveStatus(page, "Couldn't save")).toBeHidden();
  expect((await connections(app))[0].endpoint).toBe(saved);

  await key.fill("new-server-secret");
  await key.press("Enter");
  await expect.poll(async () => (await connections(app))[0].endpoint).toBe("http://127.0.0.2:9/v1");
  expect(saves).toHaveLength(1);
  const sent = JSON.parse(saves[0].llm_connections) as { endpoint: string; apiKey: string }[];
  expect([sent[0].endpoint, sent[0].apiKey]).toEqual(["http://127.0.0.2:9/v1", "new-server-secret"]);
  await expect(saveStatus(page, "Saved")).toBeVisible();
});

test("while a new address waits for its key, other connections still disable and remove, and Escape restores the address", async ({
  page,
  app,
}) => {
  await seedKeyedConnections(app);
  expect((await post(app, { llm_mode: "fallback" })).ok).toBe(true);
  const saved = (await connections(app))[0].endpoint;
  await page.goto(`${app.url}/settings?section=llm`);
  const endpoint = page.getByLabel("Endpoint", { exact: true });
  await endpoint.fill("http://127.0.0.2:9/v1");
  await endpoint.press("Enter");
  const key = page.getByLabel("Enter the API key for the new address", { exact: true });
  await expect(key).toBeVisible();

  await page.getByRole("checkbox", { name: "Enabled" }).nth(1).uncheck();
  await expect.poll(async () => (await connections(app))[1] as unknown).toMatchObject({ enabled: false });

  await page.getByRole("button", { name: "Row actions" }).nth(1).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
  await expect
    .poll(async () => (await connections(app)).map((connection) => connection.label))
    .toEqual(["Browser connection"]);
  await expect(saveStatus(page, "Couldn't save")).toBeHidden();

  await key.press("Escape");
  await expect(key).toBeHidden();
  await expect(endpoint).toHaveValue(saved);
  expect((await connections(app))[0].endpoint).toBe(saved);
});

test("a key typed on a new connection before its address goes with the address, without asking again", async ({
  page,
  app,
}) => {
  await page.goto(`${app.url}/settings`);
  await page.getByRole("button", { name: "Fallback", exact: true }).click();
  await page.getByRole("button", { name: "+ Add connection" }).click();
  await expect(page.getByLabel("Endpoint", { exact: true })).toHaveCount(2);
  const key = page.getByLabel("API key (optional)", { exact: true }).nth(1);
  await key.fill("key-typed-first");
  const refetched = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/settings" && response.request().method() === "GET",
  );
  await key.press("Tab");
  await refetched;
  const saves = recordSaves(page);
  const endpoint = page.getByLabel("Endpoint", { exact: true }).nth(1);
  await endpoint.fill("http://127.0.0.9:9/v1");
  await endpoint.press("Tab");
  await expect.poll(async () => (await connections(app))[1]?.endpoint).toBe("http://127.0.0.9:9/v1");
  await expect(page.getByLabel("Enter the API key for the new address")).toHaveCount(0);
  expect((await connections(app))[1].apiKey).toBe("__SUBSMELT_SECRET_REDACTED__");
  expect(saves.map((body) => JSON.parse(body.llm_connections)[1].apiKey)).toEqual(["key-typed-first"]);
});

test("Test and Fetch models do not run on a new address that still waits for its key", async ({ page, app }) => {
  const other = await trapServer();
  try {
    await seedKeyedConnections(app);
    await page.goto(`${app.url}/settings?section=llm`);
    const endpoint = page.getByLabel("Endpoint", { exact: true });
    await endpoint.fill(`${other.url}/v1`);
    await endpoint.press("Enter");
    await page.getByRole("button", { name: "Test", exact: true }).first().click();
    await expect(page.getByText("Enter the API key for the new address first.").first()).toBeVisible();
    await page
      .getByRole("button", { name: /Fetch models/ })
      .first()
      .click();
    await delay(800);
    expect(other.hits).toEqual([]);
  } finally {
    await other.close();
  }
});

test("Whisper Test does not report on the saved server while the field shows a URL that was not saved", async ({
  page,
  app,
}) => {
  const saved = await trapServer();
  const typed = await trapServer();
  try {
    expect(
      (await post(app, { transcription_backend_url: saved.url, transcription_backend_token: "whisper-secret" })).ok,
    ).toBe(true);
    await page.goto(`${app.url}/settings?section=stt`);
    const url = page.getByLabel("Backend URL", { exact: true });
    await expect(url).toHaveValue(saved.url);
    await url.fill(typed.url);
    const testButton = page.getByRole("button", { name: "Test speech-to-text" });
    await testButton.click();
    await expect(page.getByLabel("Enter the token for the new backend")).toBeVisible();
    await testButton.click();
    await expect(page.getByText("Save the new backend URL first.").first()).toBeVisible();
    await expect(page.getByText("Speech-to-text backend is reachable.")).toHaveCount(0);
    expect(typed.hits).toEqual([]);
  } finally {
    await saved.close();
    await typed.close();
  }
});

test("Enter that ends an IME composition does not save the field", async ({ page, app }) => {
  await page.goto(`${app.url}/settings?section=stt`);
  const saves = recordSaves(page);
  const url = page.getByLabel("Backend URL", { exact: true });
  await url.pressSequentially("http://10.0.0.9:8001", { delay: 10 });
  await url.evaluate((input) =>
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true })),
  );
  await delay(800);
  expect(saves).toEqual([]);
  await url.press("Enter");
  await expect.poll(async () => (await app.settings()).transcription_backend_url).toBe("http://10.0.0.9:8001");
});

test("Escape puts a structured field back to its saved value, and leaving it then saves nothing", async ({
  page,
  app,
}) => {
  await page.goto(`${app.url}/settings?section=youtube`);
  const saves = recordSaves(page);
  const folder = page.getByLabel("Download folder", { exact: true });
  const savedFolder = await folder.inputValue();
  await folder.fill("Typed/Then/Cancelled");
  await folder.press("Escape");
  await expect(folder).toHaveValue(savedFolder);
  await folder.press("Tab");
  await delay(800);
  expect(saves).toEqual([]);
  expect((await app.settings()).youtube_download_dir).toBe(savedFolder);
});

test("Back with a new address typed over a saved key says it was not saved, sends nothing, and Settings shows the saved address", async ({
  page,
  app,
}) => {
  await seedKeyedConnections(app);
  const saved = (await connections(app))[0].endpoint;
  await page.goto(`${app.url}/`);
  await page.getByRole("link", { name: "Settings" }).first().click();
  const saves = recordSaves(page);
  const endpoint = page.getByLabel("Endpoint", { exact: true });
  await endpoint.fill("http://127.0.0.2:9/v1");
  await page.goBack();
  await expect(page.getByText("Browser connection: the new address was not saved")).toBeVisible();
  await delay(800);
  expect(saves.filter((body) => "llm_connections" in body)).toEqual([]);
  expect((await connections(app))[0].endpoint).toBe(saved);
  await page.goForward();
  await expect(endpoint).toHaveValue(saved);
  await expect(page.getByLabel("Enter the API key for the new address", { exact: true })).toBeHidden();
});

test("a new address right after a key save waits for its key even when the refetch fails", async ({ page, app }) => {
  const other = await trapServer();
  try {
    await page.goto(`${app.url}/settings?section=llm`);
    const saves = recordSaves(page);
    let failing = false;
    await page.route("**/api/settings", (route) =>
      failing && route.request().method() === "GET" ? route.abort() : route.fallback(),
    );
    const key = page.getByLabel(/API key/).first();
    await key.fill("typed-for-the-first-server");
    failing = true;
    await key.press("Enter");
    await expect(saveStatus(page, "Saved")).toBeVisible();
    const endpoint = page.getByLabel("Endpoint", { exact: true });
    await endpoint.fill(`${other.url}/v1`);
    await endpoint.press("Enter");
    await expect(page.getByLabel("Enter the API key for the new address", { exact: true })).toBeVisible();
    await delay(800);
    expect(saves.filter((body) => body.llm_connections?.includes(other.url))).toEqual([]);
    expect((await connections(app))[0].endpoint).not.toContain(other.url);
    expect(other.hits).toEqual([]);
  } finally {
    await other.close();
  }
});

test("while a new address waits for its key, Find maximum is off and the local prompt says the saved key goes", async ({
  page,
  app,
}) => {
  await seedKeyedConnections(app);
  await page.goto(`${app.url}/settings?section=llm`);
  const endpoint = page.getByLabel("Endpoint", { exact: true });
  await endpoint.fill("http://127.0.0.2:9/v1");
  await endpoint.press("Enter");
  await expect(page.getByLabel("Enter the API key for the new address", { exact: true })).toBeVisible();
  const findMaximum = page.getByRole("button", { name: "Find maximum" }).first();
  await expect(findMaximum).toBeDisabled();
  await expect(
    page.getByText(/Leave this empty if the new server needs no key; the saved key is then removed/),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(findMaximum).toBeEnabled();
});

test("Escape in Endpoint while a new address waits for its key puts the saved address back", async ({ page, app }) => {
  await seedKeyedConnections(app);
  const saved = (await connections(app))[0].endpoint;
  await page.goto(`${app.url}/settings?section=llm`);
  const saves = recordSaves(page);
  const endpoint = page.getByLabel("Endpoint", { exact: true });
  await endpoint.fill("http://127.0.0.2:9/v1");
  await endpoint.press("Enter");
  const key = page.getByLabel("Enter the API key for the new address", { exact: true });
  await expect(key).toBeVisible();
  await endpoint.press("Escape");
  await expect(key).toBeHidden();
  await expect(endpoint).toHaveValue(saved);
  await endpoint.press("Tab");
  await delay(800);
  expect(saves).toEqual([]);
  await expect(key).toBeHidden();
});

test("a rule's Find and Replace edited one after the other are saved together once focus leaves the rule", async ({
  page,
  app,
}) => {
  await seedRule(app);
  await page.goto(`${app.url}/settings?section=corrections`);
  const saves = recordSaves(page);
  const find = page.getByLabel("Find", { exact: true }).first();
  const replace = page.getByLabel("Replace with", { exact: true }).first();
  await find.fill("Anchor");
  await find.press("Tab");
  await delay(800);
  expect(saves).toEqual([]);
  await replace.fill("AnKor");
  await page.getByLabel("Wrong word", { exact: true }).focus();
  await expect.poll(() => correctionRules(app)).toEqual([["Anchor", "AnKor"]]);
  expect(saves).toHaveLength(1);
});

test("an emptied Replace is not saved when focus leaves the rule, only on Enter", async ({ page, app }) => {
  await seedRule(app);
  await page.goto(`${app.url}/settings?section=corrections`);
  const saves = recordSaves(page);
  const replace = page.getByLabel("Replace with", { exact: true }).first();
  await replace.fill("");
  await replace.press("Tab");
  await page.getByLabel("Wrong word", { exact: true }).focus();
  await delay(800);
  expect(saves).toEqual([]);
  expect(await correctionRules(app)).toEqual([["Serenity", "Sereniti"]]);
  await replace.focus();
  await replace.press("Enter");
  await expect.poll(() => correctionRules(app)).toEqual([["Serenity", ""]]);
});

test("a finished pair in the Corrections add row is saved when Back leaves the section", async ({ page, app }) => {
  await seedRule(app);
  await page.goto(`${app.url}/settings?section=stt`);
  await page
    .getByRole("link", { name: /Corrections/ })
    .first()
    .click();
  await page.getByLabel("Wrong word", { exact: true }).fill("Kappa");
  await page.getByLabel("Correct word", { exact: true }).fill("Cappa");
  await page.goBack();
  await expect
    .poll(() => correctionRules(app))
    .toEqual([
      ["Serenity", "Sereniti"],
      ["Kappa", "Cappa"],
    ]);
});

test("the page hiding sends nothing, and a reload with a focused field's draft asks first and sends nothing", async ({
  page,
  app,
}) => {
  await page.goto(`${app.url}/settings?section=stt`);
  const saves = recordSaves(page);
  const url = page.getByLabel("Backend URL", { exact: true });
  await url.pressSequentially("http://10.0.0.9:8001", { delay: 5 });
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await delay(800);
  expect(saves).toEqual([]);
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.type());
    void dialog.accept();
  });
  await page.reload();
  await expect(url).toHaveValue("");
  expect(dialogs).toEqual(["beforeunload"]);
  expect(saves).toEqual([]);
  expect((await app.settings()).transcription_backend_url).toBe("");
});

test("a connection added on this page asks for the key again once its key is saved and its address moves", async ({
  page,
  app,
}) => {
  const a = await trapServer();
  const b = await trapServer();
  try {
    const connections = async () =>
      JSON.parse((await app.settings()).llm_connections).map((c: Record<string, string>) => [c.endpoint, c.apiKey]);
    await page.goto(`${app.url}/settings`);
    await page.getByRole("button", { name: "Fallback", exact: true }).click();
    await page.getByRole("button", { name: "+ Add connection" }).click();
    const endpoint = page.getByLabel("Endpoint", { exact: true }).nth(1);
    await endpoint.fill(`${a.url}/v1`);
    await endpoint.press("Tab");
    await expect.poll(async () => (await connections())[1]?.[0]).toBe(`${a.url}/v1`);
    const key = page.getByLabel("API key (optional)", { exact: true }).nth(1);
    await key.fill("key-for-a");
    await key.press("Tab");
    await expect.poll(async () => (await connections())[1]?.[1]).toBe("__SUBSMELT_SECRET_REDACTED__");
    await expect(key).toHaveAttribute("placeholder", "••••••••");

    await endpoint.fill(`${b.url}/v1`);
    await endpoint.press("Tab");

    await expect(page.getByLabel("Enter the API key for the new address")).toBeVisible();
    await delay(800);
    expect((await connections())[1]?.[0]).toBe(`${a.url}/v1`);
    expect(b.hits.filter((hit) => hit.includes("key-for-a"))).toEqual([]);
  } finally {
    await a.close();
    await b.close();
  }
});
