import fs from "node:fs";
import { test as base, expect, type Page } from "@playwright/test";
import { type AppFixture, createApp } from "./fixtures";
import { PRIMARY_CONTENT, expectDeliberateLayout, findLayoutDefects } from "./layout-checks";
import { FIRST_PLAYLIST_TITLE, PLAYLIST_IDS, UNCONFIRMED_DATES, seedRealisticState } from "./width-matrix-data";

const WIDTHS = [
  { name: "phone", width: 375, height: 812 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "desktop", width: 1280, height: 800 },
] as const;

interface MatrixPage {
  name: string;
  path: string;
  /** A closed section to open first, by its title's translation key, and what shows once it has loaded. */
  expand?: { title: string; loaded: string };
}

const PAGES: readonly MatrixPage[] = [
  { name: "Library files", path: "/?status=all" },
  { name: "Library transcriptions", path: "/?view=transcriptions" },
  { name: "YouTube playlists", path: "/youtube" },
  { name: "YouTube playlist detail", path: `/youtube?playlist=${PLAYLIST_IDS[0]}` },
  { name: "YouTube notes", path: "/youtube?tab=notes" },
  { name: "Transcribe", path: "/whisper" },
  { name: "Convert", path: "/convert" },
  { name: "Settings connections", path: "/settings?section=llm" },
  { name: "Settings engine", path: "/settings?section=engine" },
  { name: "Settings corrections", path: "/settings?section=corrections" },
  { name: "Settings sources", path: "/settings?section=sources" },
  { name: "Settings transcription", path: "/settings?section=stt" },
  { name: "Settings YouTube", path: "/settings?section=youtube" },
  { name: "Settings interface", path: "/settings?section=iface" },
  { name: "Settings languages", path: "/settings/languages" },
  { name: "Settings usage", path: "/settings/usage" },
  { name: "Logs", path: "/settings/logs" },
  {
    name: "Logs overview",
    path: "/settings/logs",
    expand: { title: "logs.overview.title", loaded: 'svg[role="img"]' },
  },
];

const LOCALES = ["de", "ru"] as const;

/** One server per worker, seeded once: every page reads the same realistic state. */
const test = base.extend<object, { seeded: AppFixture }>({
  seeded: [
    async ({ browserName }, use) => {
      const { app, dispose } = await createApp(`matrix-${browserName}`);
      try {
        await seedRealisticState(app);
        await use(app);
      } finally {
        await dispose();
      }
    },
    { scope: "worker", timeout: 120_000 },
  ],
});

test.use({ timezoneId: "UTC" });
test.describe.configure({ mode: "parallel" });

function translate(locale: string, key: string): string {
  const bundle = JSON.parse(
    fs.readFileSync(new URL(`../../src/client/locales/${locale}/translation.json`, import.meta.url), "utf8"),
  );
  return key.split(".").reduce((node, part) => node[part], bundle);
}

async function visit(page: Page, url: string, locale: string, expand: MatrixPage["expand"]) {
  await page.addInitScript((language) => {
    localStorage.setItem("subsmelt_setup_dismissed", "1");
    localStorage.setItem("i18nextLng", language);
  }, locale);
  await page.goto(url);
  // Measure the page its answers built: a status that lands later, such as the YouTube page's, adds banners and paths.
  await page.waitForLoadState("networkidle");
  await expect(page.getByTestId(PRIMARY_CONTENT)).toBeVisible();
  if (expand) {
    await page.getByRole("button", { name: translate(locale, expand.title), exact: true }).click();
    await expect(page.locator(expand.loaded).first()).toBeVisible();
  }
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
}

for (const { name, path, expand } of PAGES) {
  for (const viewport of WIDTHS) {
    test(`${name} at ${viewport.width}px`, async ({ page, seeded }) => {
      await page.setViewportSize(viewport);
      await visit(page, `${seeded.url}${path}`, "en", expand);
      await expectDeliberateLayout(page, { touchTargets: viewport.width < 768, firstRow: !expand });
    });
  }
  for (const locale of LOCALES) {
    test(`${name} in ${locale} at 375px`, async ({ page, seeded }) => {
      await page.setViewportSize(WIDTHS[0]);
      await visit(page, `${seeded.url}${path}`, locale, expand);
      await expectDeliberateLayout(page, { touchTargets: true, firstRow: !expand });
    });
  }
}

/** Whether every line of an element shows: no line clamp, and nothing cut by its own box or any box up to its card. */
const fullyShown = (element: Element) => {
  for (let node: Element | null = element; node && node.tagName !== "SECTION"; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.webkitLineClamp !== "none" || style.textOverflow === "ellipsis") return false;
    if (node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1) return false;
  }
  return true;
};

/** How far above the phone's tab bar a playlist's first video must start, so it reads as the start of a list. */
const FIRST_VIDEO_CLEARANCE_PX = 24;

for (const locale of ["en", "de", "ru"] as const) {
  test(`a playlist's first video starts clear of the fold on a phone in ${locale}`, async ({ page, seeded }) => {
    await page.setViewportSize(WIDTHS[0]);
    await visit(page, `${seeded.url}/youtube?playlist=${PLAYLIST_IDS[0]}`, locale, undefined);
    await expect(page.getByText(` · ${translate(locale, "youtube.summary.unmounted")}`)).toBeVisible();
    expect((await findLayoutDefects(page)).firstRowClearance).toBeGreaterThanOrEqual(FIRST_VIDEO_CLEARANCE_PX);
  });

  test(`a playlist's header shows its whole title, folder and unconfirmed dates on a phone in ${locale}`, async ({
    page,
    seeded,
  }) => {
    await page.setViewportSize(WIDTHS[0]);
    await visit(page, `${seeded.url}/youtube?playlist=${PLAYLIST_IDS[0]}`, locale, undefined);
    const header = page
      .locator("section")
      .filter({ has: page.getByRole("heading", { level: 2 }) })
      .first();
    const notice = translate(locale, "youtube.summary.datesUnconfirmed_other").replace(
      "{{count}}",
      String(UNCONFIRMED_DATES),
    );
    for (const text of [
      header.getByText(FIRST_PLAYLIST_TITLE, { exact: true }),
      header.getByText(/^YouTube\/Serenity Engineering Deep Dive/),
      header.getByText(notice, { exact: true }),
      header.getByText(` · ${translate(locale, "youtube.summary.unmounted")}`, { exact: true }),
    ]) {
      await expect(text).toBeVisible();
      expect(await text.evaluate(fullyShown)).toBe(true);
    }
  });
}

test("a playlist's status tabs fade only at an end with more tabs past it", async ({ page, seeded }) => {
  const fades = async () => {
    const strip = page
      .locator("[data-scroll-strip]")
      .filter({ has: page.getByRole("tab") })
      .first();
    return strip.evaluate((element) => {
      const style = getComputedStyle(element);
      return { start: style.getPropertyValue("--fade-start"), end: style.getPropertyValue("--fade-end") };
    });
  };
  await page.setViewportSize(WIDTHS[1]);
  await visit(page, `${seeded.url}/youtube?playlist=${PLAYLIST_IDS[0]}`, "en", undefined);
  expect(await fades()).toEqual({ start: "0px", end: "32px" });
  await page.setViewportSize(WIDTHS[2]);
  await expect.poll(fades).toEqual({ start: "0px", end: "0px" });
});

test("on a phone Transcribe heads its folded run options with an h2 that names the language", async ({
  page,
  seeded,
}) => {
  await page.setViewportSize(WIDTHS[0]);
  await visit(page, `${seeded.url}/whisper`, "en", undefined);
  const heading = page.getByRole("heading", { level: 2, name: /^Run options/ });
  await expect(heading).toContainText("Auto-detect");
  await expect(heading).not.toContainText(/\bauto\b/);
  await expect(heading.getByRole("button")).toHaveAttribute("aria-expanded", "false");
});

test("each Languages switch is named after its language", async ({ page, seeded }) => {
  await visit(page, `${seeded.url}/settings/languages`, "en", undefined);
  for (const language of ["French", "German", "Chinese (Traditional)"])
    await expect(page.getByRole("switch", { name: `Enabled for ${language}`, exact: true })).toBeChecked();
});
