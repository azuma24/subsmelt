import type { ResolvedSource } from "./folder-settings.js";

export const BATCH_STATES = ["running", "paused", "cancelled", "done"] as const;
export type BatchState = (typeof BATCH_STATES)[number];

export const FOLDER_SCOPES = ["folder", "subfolders"] as const;
export type FolderScope = (typeof FOLDER_SCOPES)[number];

export interface TranslationBatch {
  id: number;
  folder: string;
  scope: FolderScope;
  taskId: number;
  targetLang: string;
  langCode: string;
  state: BatchState;
  createdAt: string;
  total: number;
  settled: number;
  translating: number;
  failed: number;
}

export type FolderTranslationTarget = { taskId: number } | { langCode: string; targetLang: string };

export type FolderTranslationRequest = {
  folder: string;
  scope: FolderScope;
  embedded: boolean;
} & FolderTranslationTarget;

export interface FolderTranslationSources {
  sidecar: number;
  fallback: number;
  embedded: number;
}

export interface FolderTranslationSkips {
  alreadyTarget: number;
  alreadyQueued: number;
  noSubtitle: number;
  pictureOnly: number;
  notWritable: number;
}

export interface FolderTranslationEstimate {
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  basis: "history" | "default";
  budget: { monthlyTokens: number; monthTokens: number } | null;
}

export interface FolderTranslationPreview {
  source: ResolvedSource;
  videos: number;
  translate: FolderTranslationSources;
  /** Videos that hold the language already: the track is saved beside them instead. */
  extract: number;
  skip: FolderTranslationSkips;
  estimate: FolderTranslationEstimate;
}
