import test from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../test-render";
import { DesktopSidebar, MobileBottomNav } from "./shell";
import { isNavActive, NAV_ITEMS } from "./constants";
import { legacyRedirect } from "./redirects";
import { SettingsSubpageLinks } from "../features/settings/SettingsSubpageLinks";

const ORDER = ["Library", "Transcribe", "YouTube", "Settings"];

test("the sidebar lists the four destinations in order", () => {
  const page = renderPage(<DesktopSidebar queueRunning={false} dependencyWaits={[]} errorCount={0} currentPath="/" />);
  assert.deepEqual(page.links, ORDER);
});

test("the sidebar's LLM line opens the connection list", () => {
  const llmStatus = {
    mode: "fallback",
    connections: ["a", "b", "c"].map((id) => ({ id, label: id, model: "m", host: "h", state: "idle", jobIds: [] })),
  };
  const page = renderPage(<DesktopSidebar queueRunning={false} dependencyWaits={[]} errorCount={0} currentPath="/" />, [
    [["llm-status"], llmStatus],
  ]);
  assert.ok(page.buttons.includes("LLM · Fallback · 3 connections"));
  assert.match(page.html, /aria-expanded="false"/);
});

test("while work waits for the Whisper backend, the sidebar's queue line says so with the cause, not Queue idle", () => {
  const wait = {
    dependency: "whisper" as const,
    engines: ["transcription" as const],
    since: Date.UTC(2026, 11, 8, 14, 2),
    nextTryAt: Date.UTC(2026, 11, 8, 14, 12),
    cause: "refused" as const,
    lastError: "connect ECONNREFUSED 10.0.0.5:8001",
    noticeAt: null,
  };
  const page = renderPage(
    <DesktopSidebar queueRunning={false} dependencyWaits={[wait]} errorCount={0} currentPath="/" />,
  );
  assert.match(page.text, /Waiting for Whisper backend/);
  assert.match(page.text, /Connection refused: the service is off or the port is wrong/);
  assert.doesNotMatch(page.text, /Queue idle/);
});

test("the phone bar holds exactly the same four destinations and no More sheet", () => {
  const page = renderPage(<MobileBottomNav currentPath="/whisper" />);
  assert.deepEqual(page.links, ORDER);
  assert.deepEqual(page.buttons, []);
  assert.ok(!page.text.includes("More"));
});

test("failed jobs badge the Library item", () => {
  const page = renderPage(<DesktopSidebar queueRunning={false} dependencyWaits={[]} errorCount={3} currentPath="/" />);
  assert.deepEqual(page.links, ["Library 3", "Transcribe", "YouTube", "Settings"]);
});

test("settings sub-pages keep Settings active; Library is active only at the root", () => {
  const active = (path: string) => NAV_ITEMS.filter((item) => isNavActive(item, path)).map((item) => item.path);
  assert.deepEqual(active("/"), ["/"]);
  assert.deepEqual(active("/settings/logs"), ["/settings"]);
  assert.deepEqual(active("/settings/languages"), ["/settings"]);
  assert.deepEqual(active("/settings/usage"), ["/settings"]);
  assert.deepEqual(active("/convert"), []);
});

test("old Translations and Logs URLs redirect into Settings, keeping the query", () => {
  assert.equal(legacyRedirect("/translations", ""), "/settings/languages");
  assert.equal(legacyRedirect("/tasks", ""), "/settings/languages");
  assert.equal(legacyRedirect("/logs", "?job=12"), "/settings/logs?job=12");
  assert.equal(legacyRedirect("/settings", ""), null);
});

test("the old Activity URL opens the home page, keeping its query", () => {
  assert.equal(legacyRedirect("/activity", ""), "/");
  assert.equal(legacyRedirect("/activity", "?status=error"), "/?status=error");
  assert.equal(legacyRedirect("/activity", "?view=jobs&x=1"), "/?view=jobs&x=1");
});

test("Settings links its own pages in order: Languages, Usage, Logs", () => {
  const page = renderPage(<SettingsSubpageLinks variant="rows" />);
  assert.deepEqual(page.links, ["Languages", "Usage", "Logs"]);
  assert.match(page.html, /href="\/settings\/usage"/);
});

test("the sidebar's theme button says it is the theme, not just its value", () => {
  const page = renderPage(<DesktopSidebar queueRunning={false} dependencyWaits={[]} errorCount={0} currentPath="/" />);
  assert.ok(page.buttons.includes("Theme: System"), page.buttons.join(" | "));
});
