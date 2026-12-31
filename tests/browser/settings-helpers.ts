import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "@playwright/test";
import { expect } from "./fixtures";

export type App = { url: string; settings: () => Promise<Record<string, string>> };

/** A save from another device that has just loaded the settings. */
export const post = async (app: App, body: Record<string, string>) =>
  fetch(`${app.url}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ _base_revisions: (await app.settings())._revisions, ...body }),
  });

/** The settings bodies the page posts from now on. */
export function recordSaves(page: Page): Record<string, string>[] {
  const saves: Record<string, string>[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/settings")
      saves.push(request.postDataJSON());
  });
  return saves;
}

export const saveStatus = (page: Page, text: string) =>
  page.locator("header").getByRole("status").filter({ hasText: text });

/** A server that answers anything, and records each request's path and headers. */
export async function trapServer(
  models: object[] = [{ id: "trap-model", object: "model" }],
  reply?: (url: string) => unknown,
) {
  const hits: string[] = [];
  const server = http.createServer((request, response) => {
    hits.push(`${request.url} ${request.headers.authorization ?? ""}`);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(reply?.(request.url ?? "") ?? { status: "ok", ok: true, data: models }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    hits,
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

type Rule = { id: string; find: string; replace: string };

export const correctionRule = (id: string, find: string, replace: string) => ({
  id,
  find,
  replace,
  stage: "output",
  match: "word",
  caseSensitive: true,
  enabled: true,
  languages: [],
});

export async function seedRules(app: App, rules: Rule[]) {
  const lists = [{ id: "l1", name: "Names", enabled: true, paths: [""], rules }];
  expect((await post(app, { correction_rule_sets: JSON.stringify(lists) })).ok).toBe(true);
}

export const seedRule = (app: App) => seedRules(app, [correctionRule("r1", "Serenity", "Sereniti")]);

export const correctionRules = async (app: App) =>
  (JSON.parse((await app.settings()).correction_rule_sets) as { rules: Rule[] }[])[0].rules.map((rule) => [
    rule.find,
    rule.replace,
  ]);
