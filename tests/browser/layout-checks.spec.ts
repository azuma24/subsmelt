import { expect, test } from "@playwright/test";
import { findLayoutDefects, type LayoutDefects } from "./layout-checks";

type Finding = "overflow" | "collisions" | "cutText";

interface PlantedDefect {
  name: string;
  /** Markup with the defect, which the named check must report. */
  broken: string;
  /** The same markup laid out properly, which every check must pass. */
  fixed: string;
  finds: Finding;
}

const PLANTED: readonly PlantedDefect[] = [
  {
    name: "a button pushed wholly out of a truncating row",
    broken: `
      <div style="width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:8px">
        <span>Serenity Engineering Deep Dive into Redundant Gateways and Failover</span>
        <button type="button" style="min-height:44px">Delete</button>
      </div>`,
    fixed: `
      <div style="width:300px;display:flex;align-items:center;gap:8px;padding:8px">
        <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">Serenity Engineering Deep Dive into Redundant Gateways and Failover</span>
        <button type="button" style="min-height:44px;flex-shrink:0">Delete</button>
      </div>`,
    finds: "overflow",
  },
  {
    name: "buttons on a wrapped line that a fixed height hides",
    broken: `
      <div style="width:300px;height:44px;overflow:hidden;display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:0 8px">
        <span style="line-height:44px">Serenity Engineering Deep Dive into</span>
        <button type="button" style="min-height:44px">Retry</button><button type="button" style="min-height:44px">Remove</button>
      </div>`,
    fixed: `
      <div style="width:300px;min-height:44px;display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:0 8px">
        <span style="line-height:44px">Serenity Engineering Deep Dive into</span>
        <button type="button" style="min-height:44px">Retry</button><button type="button" style="min-height:44px">Remove</button>
      </div>`,
    finds: "overflow",
  },
  {
    name: "a button label wider than its button, over the next text",
    broken: `
      <div style="display:flex;gap:4px;width:340px;align-items:center">
        <button type="button" style="width:70px;min-height:44px;white-space:nowrap;padding:0;text-align:left">Alle fehlgeschlagenen wiederholen</button>
        <span>40 angezeigt</span>
      </div>`,
    fixed: `
      <div style="display:flex;flex-wrap:wrap;gap:4px;width:340px;align-items:center">
        <button type="button" style="min-height:44px;padding:0 8px">Alle fehlgeschlagenen wiederholen</button>
        <span>40 angezeigt</span>
      </div>`,
    finds: "overflow",
  },
  {
    name: "text in a faded card over the next card's text",
    broken: `
      <div style="display:flex;gap:8px;width:340px">
        <div style="opacity:.6;width:120px;border:1px solid #888;padding:8px"><span style="white-space:nowrap">Chinese (Traditional, Hong Kong)</span></div>
        <div style="width:200px;border:1px solid #888;padding:8px"><span>Enabled · custom prompt</span></div>
      </div>`,
    fixed: `
      <div style="display:flex;gap:8px;width:340px">
        <div style="opacity:.6;width:120px;border:1px solid #888;padding:8px"><span>Chinese (Traditional, Hong Kong)</span></div>
        <div style="width:200px;border:1px solid #888;padding:8px"><span>Enabled · custom prompt</span></div>
      </div>`,
    finds: "collisions",
  },
  {
    name: "a wide panel hidden in an overflow-x-auto wrapper",
    broken: `
      <div class="overflow-x-auto" style="overflow-x:auto;width:340px">
        <div style="width:900px;display:flex;justify-content:space-between;padding:8px"><span>Folder defaults</span><button type="button" style="min-height:44px">Save changes</button></div>
      </div>`,
    fixed: `
      <div style="width:340px">
        <div style="display:flex;justify-content:space-between;padding:8px"><span>Folder defaults</span><button type="button" style="min-height:44px">Save changes</button></div>
      </div>`,
    finds: "overflow",
  },
  {
    name: "a scroll strip too short for its own tabs",
    broken: `
      <div data-scroll-strip style="overflow-x:auto;width:200px;height:30px;display:flex;gap:4px">
        <button type="button" style="min-height:44px;white-space:nowrap">All 60</button>
        <button type="button" style="min-height:44px;white-space:nowrap">In progress</button>
        <button type="button" style="min-height:44px;white-space:nowrap">Needs attention</button>
      </div>`,
    fixed: `
      <div data-scroll-strip style="overflow-x:auto;width:200px;display:flex;gap:4px">
        <button type="button" style="min-height:44px;white-space:nowrap">All 60</button>
        <button type="button" style="min-height:44px;white-space:nowrap">In progress</button>
        <button type="button" style="min-height:44px;white-space:nowrap">Needs attention</button>
      </div>`,
    finds: "overflow",
  },
  {
    name: "text sliced through a line by a fixed height",
    broken: `
      <p style="width:300px;height:22px;line-height:16px;overflow:hidden">The translation provider closed the connection before it sent a complete response; the request will be retried.</p>`,
    fixed: `
      <p style="width:300px;line-height:16px;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:1;overflow:hidden">The translation provider closed the connection before it sent a complete response; the request will be retried.</p>`,
    finds: "cutText",
  },
  {
    name: "a truncated flex row that cuts its last item with no ellipsis",
    broken: `
      <div style="width:300px;display:flex;gap:8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:8px">
        <span>Serenity Engineering Deep Dive into Redundant Gateways</span><span>3 failed · 12 queued · 41 done</span>
      </div>`,
    fixed: `
      <div style="width:300px;display:flex;gap:8px;white-space:nowrap;padding:8px">
        <span style="min-width:0;overflow:hidden;text-overflow:ellipsis">Serenity Engineering Deep Dive into Redundant Gateways</span><span style="flex-shrink:0">3 failed · 12 queued · 41 done</span>
      </div>`,
    finds: "overflow",
  },
  {
    name: "a right-aligned row cut at its start",
    broken: `
      <div style="width:300px;display:flex;justify-content:flex-end;overflow:hidden;white-space:nowrap;padding:8px 0">
        <span>Следующая проверка через 60 минут · сохранено 55 видео из 60</span>
      </div>`,
    fixed: `
      <div style="width:300px;display:flex;justify-content:flex-end;overflow:hidden;padding:8px 0">
        <span>Следующая проверка через 60 минут · сохранено 55 видео из 60</span>
      </div>`,
    finds: "overflow",
  },
  {
    name: "a badge drawn over its own parent's text",
    broken: `
      <p style="position:relative;width:300px;margin:0;line-height:20px">Needs attention after the last check
        <span style="position:absolute;left:0;top:0;background:#fc0">Blocked</span></p>`,
    fixed: `
      <p style="width:300px;margin:0;line-height:20px"><span style="background:#fc0">Blocked</span>
        Needs attention after the last check</p>`,
    finds: "collisions",
  },
  {
    name: "descenders sliced off by a height just under the line",
    broken: `
      <p style="width:300px;height:13px;line-height:16px;margin:0;overflow:hidden;font-size:14px">Upload pipeline ready, jogging gypsy query</p>`,
    fixed: `
      <p style="width:300px;height:16px;line-height:16px;margin:0;overflow:hidden;font-size:14px">Upload pipeline ready, jogging gypsy query</p>`,
    finds: "cutText",
  },
  {
    name: "a tall number drawn into the caption under it",
    broken: `
      <div style="width:200px">
        <div style="font-size:32px;line-height:1;font-weight:600;margin-bottom:-14px">1,284</div>
        <div style="font-size:12px;line-height:1.2">Queued jobs</div>
      </div>`,
    fixed: `
      <div style="width:200px">
        <div style="font-size:32px;line-height:1;font-weight:600">1,284</div>
        <div style="font-size:12px;line-height:1.2">Queued jobs</div>
      </div>`,
    finds: "collisions",
  },
  {
    name: "a two-line heading with leading too tight for its glyphs",
    broken: `
      <div style="width:220px"><h2 style="font-size:24px;line-height:0.5;margin:24px 0"><span>Serenity Engineering</span> <b>Deep Dive Report</b></h2></div>`,
    fixed: `
      <div style="width:220px"><h2 style="font-size:24px;line-height:1.1;margin:0"><span>Serenity Engineering</span> <b>Deep Dive Report</b></h2></div>`,
    finds: "collisions",
  },
  {
    name: "another field's text over an input",
    broken: `
      <div style="position:relative;width:300px"><span style="position:absolute;left:8px;top:2px;font-size:10px">Folder</span>
        <input aria-label="Download folder" style="width:100%;box-sizing:border-box;min-height:44px;padding:14px 8px 2px" value="/media/YouTube"></div>`,
    fixed: `
      <label style="position:relative;display:block;width:300px"><span style="position:absolute;left:8px;top:2px;font-size:10px">Folder</span>
        <input style="width:100%;box-sizing:border-box;min-height:44px;padding:14px 8px 2px" value="/media/YouTube"></label>`,
    finds: "collisions",
  },
];

const found = async (page: import("@playwright/test").Page, markup: string) => {
  await page.setContent(`<!doctype html><body style="margin:0;padding:8px;font:12px/1.4 sans-serif">${markup}</body>`);
  const { overflow, collisions, cutText }: LayoutDefects = await findLayoutDefects(page);
  return { overflow, collisions, cutText };
};

test.describe("the layout checks", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  for (const { name, broken, fixed, finds } of PLANTED) {
    test(`report ${name}`, async ({ page }) => {
      expect((await found(page, broken))[finds]).not.toEqual([]);
      expect(await found(page, fixed)).toEqual({ overflow: [], collisions: [], cutText: [] });
    });
  }

  test("measure the first content row, not a group heading above it", async ({ page }) => {
    const list = (spacer: number) => `
      <div style="height:${spacer}px"></div>
      <div data-testid="primary-content">
        <h3 style="margin:0;line-height:32px">Needs attention</h3>
        <ul style="margin:0;padding:0"><li data-row style="padding:12px 0;line-height:20px">Serenity Engineering Deep Dive 7</li></ul>
      </div>`;
    await page.setContent(`<!doctype html><body style="margin:0;font:14px/1.4 sans-serif">${list(760)}</body>`);
    expect((await findLayoutDefects(page)).firstRow).toContain("past the fold");
    await page.setContent(`<!doctype html><body style="margin:0;font:14px/1.4 sans-serif">${list(700)}</body>`);
    expect((await findLayoutDefects(page)).firstRow).toBeNull();
  });

  test("measure a list that scrolls inside the block by the line it shows", async ({ page }) => {
    const lines = Array.from({ length: 200 }, (_, i) => `<p style="margin:0;line-height:20px">Log line ${i}</p>`);
    await page.setContent(`<!doctype html><body style="margin:0;font:14px/1.4 sans-serif">
      <div style="height:600px"></div>
      <div data-testid="primary-content"><div id="log" style="height:150px;overflow-y:auto">${lines.join("")}</div></div>
    </body>`);
    await page.locator("#log").evaluate((log) => log.scrollTo(0, log.scrollHeight));
    expect((await findLayoutDefects(page)).firstRow).toBeNull();
  });

  test("let a pinned bar sit over the text it scrolls past", async ({ page }) => {
    const markup = `
      <p style="width:300px">${"Serenity Engineering Deep Dive into Redundant Gateways. ".repeat(40)}</p>
      <nav style="position:fixed;left:0;right:0;bottom:0;height:56px;background:#fff"><a href="#top" style="display:block;min-height:44px">Library</a></nav>`;
    expect(await found(page, markup)).toEqual({ overflow: [], collisions: [], cutText: [] });
  });
});
