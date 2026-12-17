import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LANGUAGES } from "../app/constants";

const localeDirs = LANGUAGES.map((lang) => lang.code);

const requiredTranscriptionKeys = [
  "settings.transcription.title",
  "settings.transcription.description",
  "settings.transcription.enableLabel",
  "settings.transcription.enableHelp",
  "settings.transcription.backendUrl",
  "settings.transcription.backendUrlHelp",
  "settings.transcription.model",
  "settings.transcription.modelBase",
  "settings.transcription.modelSmall",
  "settings.transcription.modelMedium",
  "settings.transcription.language",
  "settings.transcription.languageAuto",
  "settings.transcription.device",
  "settings.transcription.deviceHelp",
  "settings.transcription.missingSubtitleBehavior",
  "settings.transcription.missingAsk",
  "settings.transcription.missingAutoTranscribe",
  "settings.transcription.missingAutoTranscribeTranslate",
  "settings.transcription.testButton",
  "settings.transcription.testReachable",
  "settings.transcription.testNotReachable",
  "settings.transcription.readiness.title",
  "settings.transcription.readiness.disabledSummary",
  "settings.transcription.readiness.needsBackendSummary",
  "settings.transcription.readiness.checkingSummary",
  "settings.transcription.readiness.readySummary",
  "settings.transcription.readiness.unreachableSummary",
  "settings.transcription.readiness.saveBeforeRefresh",
  "settings.transcription.readiness.refreshing",
  "settings.transcription.readiness.refresh",
  "settings.transcription.readiness.feature",
  "settings.transcription.readiness.enabled",
  "settings.transcription.readiness.disabled",
  "settings.transcription.readiness.backendUrl",
  "settings.transcription.readiness.notConfigured",
  "settings.transcription.readiness.backendReachability",
  "settings.transcription.readiness.skipped",
  "settings.transcription.readiness.reachable",
  "settings.transcription.readiness.missingUrl",
  "settings.transcription.readiness.notReachable",
  "settings.transcription.readiness.ffmpeg",
  "settings.transcription.readiness.unknown",
  "settings.transcription.readiness.available",
  "settings.transcription.readiness.missing",
  "settings.transcription.readiness.cpuRamFit",
  "settings.transcription.readiness.availableTotal",
  "settings.transcription.readiness.selectedModel",
  "settings.transcription.readiness.recommendedCpu",
  "settings.transcription.readiness.minimum",
  "settings.transcription.readiness.ramRecommended",
  "settings.transcription.readiness.ramMinimumOnly",
  "settings.transcription.readiness.ramBelowMinimum",
  "settings.transcription.readiness.ramDetailsPending",
  "settings.transcription.readiness.backendCapabilities",
  "settings.transcription.readiness.models",
  "settings.transcription.readiness.outputFormats",
  "settings.transcription.readiness.devices",
  "settings.transcription.readiness.computeTypes",
  "settings.transcription.readiness.vad",
  "settings.transcription.readiness.supported",
  "settings.transcription.readiness.notAdvertised",
  "settings.transcription.readiness.modelNotAdvertised",
  "settings.transcription.readiness.outputNotAdvertised",
  "settings.transcription.readiness.modelCache",
  "settings.transcription.readiness.cacheRoot",
  "settings.transcription.readiness.cachePath",
  "settings.transcription.readiness.notFound",
  "settings.transcription.readiness.status",
  "settings.transcription.readiness.cached",
  "settings.transcription.readiness.notCachedYet",
  "settings.transcription.readiness.firstRunDownload",
  "settings.transcription.readiness.cachePending",
  "settings.transcription.readiness.currentDefaults",
  "settings.transcription.readiness.backendMessage",
  "settings.transcription.readiness.firstRunQuiet",
  "scan.transcription.preflighting",
  "scan.transcription.transcribing",
  "scan.transcription.queueing",
  "scan.transcription.completeQueued",
  "scan.transcription.completeSubtitle",
  "scan.transcription.skipped",
  "scan.transcription.failed",
  "scan.transcription.working",
  "scan.transcription.transcribe",
  "scan.transcription.transcribeTranslate",
  "scan.transcription.progressPct",
  "scan.transcription.cancel",
  "scan.transcription.cancelling",
  "scan.transcription.cancelled",
];

function getNested(obj: unknown, dottedKey: string): unknown {
  return dottedKey.split(".").reduce<unknown>((current, segment) => {
    if (typeof current !== "object" || current === null) return undefined;
    return (current as Record<string, unknown>)[segment];
  }, obj);
}

for (const locale of localeDirs) {
  test(`transcription locale keys are present for ${locale}`, () => {
    const file = join(process.cwd(), "src", "client", "locales", locale, "translation.json");
    const data = JSON.parse(readFileSync(file, "utf8"));
    const missing = requiredTranscriptionKeys.filter((key) => typeof getNested(data, key) !== "string");
    assert.deepEqual(missing, []);
  });
}
