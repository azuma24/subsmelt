import fs from "node:fs";
import { getAllSettings } from "./config.js";
import { resolveConnectionPool } from "./connections.js";
import db from "./db.js";
import { estimateCost } from "./pricing.js";
import { monthBudget } from "./usage.js";
import type { FolderTranslationEstimate } from "../shared/translation-batches.js";

const TEXT_TOKENS_PER_BYTE = 0.15;
const INPUT_PASSES = 3;
const DEFAULT_RATE = { input: TEXT_TOKENS_PER_BYTE * INPUT_PASSES, output: TEXT_TOKENS_PER_BYTE };
const CALIBRATION_JOBS = 50;
const MIN_CALIBRATION_JOBS = 5;

function tokenRate(): { rate: typeof DEFAULT_RATE; basis: FolderTranslationEstimate["basis"] } {
  const jobs = db
    .prepare(
      `SELECT srt_path, input_tokens, output_tokens FROM jobs
       WHERE status = 'done' AND input_tokens > 0 ORDER BY updated_at DESC LIMIT ?`,
    )
    .all(CALIBRATION_JOBS) as { srt_path: string; input_tokens: number; output_tokens: number }[];
  let bytes = 0;
  let input = 0;
  let output = 0;
  let samples = 0;
  for (const job of jobs) {
    const size = fs.statSync(job.srt_path, { throwIfNoEntry: false })?.size;
    if (!size) continue;
    bytes += size;
    input += job.input_tokens;
    output += job.output_tokens;
    samples += 1;
  }
  if (samples < MIN_CALIBRATION_JOBS) return { rate: DEFAULT_RATE, basis: "default" };
  return { rate: { input: input / bytes, output: output / bytes }, basis: "history" };
}

export function estimateTranslation(sourceBytes: number): FolderTranslationEstimate {
  const { rate, basis } = tokenRate();
  const inputTokens = Math.round(sourceBytes * rate.input);
  const outputTokens = Math.round(sourceBytes * rate.output);
  const primary = resolveConnectionPool(getAllSettings()).pool[0];
  const priced = primary?.provider && primary.provider !== "local" ? primary : null;
  const budget = monthBudget(new Date());
  return {
    inputTokens,
    outputTokens,
    costUsd: priced ? estimateCost(priced.model, inputTokens, outputTokens) : null,
    basis,
    budget: budget && { monthlyTokens: budget.monthlyTokens, monthTokens: budget.monthTokens },
  };
}
