import { createRequire } from "node:module";
import type { CorrectionMatcher } from "../shared/corrections.js";

interface Native {
  matchTaskOutputs(keys: string[], stems: string[], suffixes: string[]): number[];
  measureCues(texts: string[], halfWidth: number, thai: boolean, wrapWidth: number): number[];
  CorrectionMatcher: new (patterns: string[]) => CorrectionMatcher;
  parseSubtitles(
    content: string,
    vtt: boolean,
  ): {
    header?: string;
    starts: number[];
    ends: number[];
    texts: string[];
    settings: string[];
  } | null;
  convertSubtitles(content: string, fromVtt: boolean, toVtt: boolean): string | null;
}

// src/server and dist/server have the same relative path to the installed addon.
function loadNative(): Native | undefined {
  if (process.env.SUBSMELT_NATIVE === "off") return;
  try {
    const binding = createRequire(import.meta.url)("../../native/subsmelt.node") as Native;
    for (const name of [
      "matchTaskOutputs",
      "measureCues",
      "CorrectionMatcher",
      "parseSubtitles",
      "convertSubtitles",
    ] as const) {
      if (typeof binding[name] !== "function") throw new Error(`Missing native function ${name}`);
    }
    return binding;
  } catch (error) {
    if (process.env.SUBSMELT_NATIVE === "required") throw error;
    if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") {
      console.warn("SubSmelt native module unavailable, using TypeScript", error);
    }
  }
}

export const native = loadNative();
