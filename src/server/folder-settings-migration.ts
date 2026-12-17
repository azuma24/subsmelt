import path from "node:path";
import {
  emptyFolderSettings,
  inheritsEverything,
  TRI_STATES,
  type FolderSettings,
  type NoSubtitleBehavior,
  type TriState,
} from "../shared/folder-settings.js";
import { SUBTITLE_LANGUAGE_TAG } from "../shared/subtitle-intake.js";

export const RETIRED_FOLDER_RULE_KEYS = ["directory_rules", "subtitle_intake_rules"] as const;

interface LegacyDirectoryRule {
  path: string;
  enabled: boolean;
  translateWithoutVideo: TriState;
  taskIds: number[];
}

interface LegacyIntakeRule {
  path: string;
  language: string;
  fallback: "off" | "transcribe" | "transcribe_and_translate";
  otherLanguages: boolean;
}

function parseJsonArray(raw: string): unknown[] {
  try {
    const value: unknown = JSON.parse(raw || "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function legacyRulePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/\\/g, "/");
  if (cleaned.includes("\0")) return null;
  const normalized = path.posix.normalize(cleaned.replace(/^\/+/, ""));
  if (normalized === "." || normalized === "") return "";
  if (normalized.startsWith("../") || normalized === "..") return null;
  return normalized.replace(/\/+$/, "");
}

function legacyDirectoryRules(raw: string): LegacyDirectoryRule[] {
  const rules: LegacyDirectoryRule[] = [];
  for (const entry of parseJsonArray(raw)) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const rulePath = legacyRulePath(e.path);
    if (typeof e.id !== "string" || !e.id || rulePath === null) continue;
    const taskIds: number[] = [];
    for (const id of Array.isArray(e.taskIds) ? e.taskIds : []) {
      if (typeof id === "number" && Number.isFinite(id) && !taskIds.includes(id)) taskIds.push(id);
    }
    rules.push({
      path: rulePath,
      enabled: e.enabled !== false,
      translateWithoutVideo: TRI_STATES.includes(e.translateWithoutVideo as TriState)
        ? (e.translateWithoutVideo as TriState)
        : "inherit",
      taskIds,
    });
  }
  return rules;
}

function isLegacyIntakeRule(value: unknown): value is LegacyIntakeRule {
  if (!value || typeof value !== "object") return false;
  const rule = value as Record<string, unknown>;
  return (
    typeof rule.path === "string" &&
    !rule.path.startsWith("/") &&
    !rule.path.includes("\\") &&
    !rule.path.includes("\0") &&
    (rule.path === "" || rule.path.split("/").every((part) => part !== "" && part !== "." && part !== "..")) &&
    typeof rule.language === "string" &&
    !/^(auto|und)$/i.test(rule.language) &&
    SUBTITLE_LANGUAGE_TAG.test(rule.language) &&
    ["off", "transcribe", "transcribe_and_translate"].includes(rule.fallback as string) &&
    (rule.otherLanguages === undefined || typeof rule.otherLanguages === "boolean")
  );
}

const NO_SUBTITLE_FROM_FALLBACK: Record<LegacyIntakeRule["fallback"], NoSubtitleBehavior> = {
  off: "ask",
  transcribe: "transcribe",
  transcribe_and_translate: "transcribe_and_translate",
};

export function foldLegacyRules(
  directoryRulesRaw: string,
  intakeRulesRaw: string,
  taskExists: (id: number) => boolean,
): { folders: FolderSettings[]; dropped: string[] } {
  const folders = new Map<string, FolderSettings>();
  const dropped: string[] = [];
  const recordAt = (folder: string) => {
    const existing = folders.get(folder);
    if (existing) return existing;
    const created: FolderSettings = { ...emptyFolderSettings(folder), newOnlySince: null };
    folders.set(folder, created);
    return created;
  };
  for (const rule of legacyDirectoryRules(directoryRulesRaw)) {
    if (!rule.enabled) {
      dropped.push(`disabled directory rule for "${rule.path || "/"}"`);
      continue;
    }
    const record = recordAt(rule.path);
    if (record.withoutVideo === "inherit") record.withoutVideo = rule.translateWithoutVideo;
    for (const id of rule.taskIds) {
      if (!taskExists(id)) dropped.push(`extra language of deleted task ${id} for "${rule.path || "/"}"`);
      else if (!record.extraTaskIds.includes(id)) record.extraTaskIds.push(id);
    }
  }
  const intakePaths = new Set<string>();
  for (const rule of parseJsonArray(intakeRulesRaw)) {
    if (!isLegacyIntakeRule(rule)) continue;
    if (intakePaths.has(rule.path)) {
      dropped.push(`second subtitle source rule for "${rule.path || "/"}"`);
      continue;
    }
    intakePaths.add(rule.path);
    const record = recordAt(rule.path);
    record.source = { kind: "language", language: rule.language, otherLanguages: rule.otherLanguages === true };
    record.noSubtitle = NO_SUBTITLE_FROM_FALLBACK[rule.fallback];
  }
  return { folders: [...folders.values()].filter((record) => !inheritsEverything(record)), dropped };
}
