import { useRef } from "react";
import { useTranslation, type TFunction } from "../../i18n";
import { Icon } from "../../ui/Icon";
import { ActionButton } from "../../ui/primitives";
import type { SaveStatus } from "./settings-form";

/** The label a refused setting has on the page, so a failure names the field. */
const FIELD_LABELS: Record<string, string> = {
  llm_connections: "settings.llmConnection.title",
  prompt: "settings.translationEngine.systemPrompt",
  context_window: "settings.translationEngine.contextWindow",
  parallel_chunks: "settings.translationEngine.parallelChunks",
  request_timeout_s: "settings.translationEngine.requestTimeout",
  correction_rule_sets: "settings.corrections.title",
  scan_profiles: "settings.sources.scanProfiles",
  monthly_token_budget: "settings.sources.monthlyTokenBudget",
  scan_hold_limit: "settings.sources.scanHoldBefore",
  transcription_provider: "settings.transcription.provider",
  whisper_backend_url: "settings.transcription.backendUrl",
  whisper_backend_token: "settings.transcription.backendToken",
  scribecrate_backend_url: "settings.transcription.backendUrl",
  scribecrate_backend_token: "settings.transcription.backendToken",
  scribecrate_beam_size: "settings.transcription.beam",
  scribecrate_temperature: "settings.transcription.temperature",
  scribecrate_initial_prompt: "settings.transcription.prompt",
  scribecrate_word_timestamps: "settings.transcription.wordTiming",
  lemonade_backend_url: "settings.transcription.backendUrl",
  lemonade_backend_token: "settings.transcription.backendToken",
  lemonade_model: "settings.transcription.model",
  transcription_backend_url: "settings.transcription.backendUrl",
  transcription_backend_token: "settings.transcription.backendToken",
  transcription_device: "settings.transcription.device",
  youtube_download_dir: "settings.youtube.downloadFolder",
};

const fieldLabel = (key: string, t: TFunction) => (FIELD_LABELS[key] ? t(FIELD_LABELS[key]) : key);

/** Each reason a failed save gives, a refused field's led by the field's label. */
export function failureReasons(status: SaveStatus, t: TFunction): string[] {
  if (status.kind === "changedElsewhere")
    return status.keys.map((key) => `${fieldLabel(key, t)}: ${t("settings.autosave.changedElsewhere")}`);
  if (status.kind !== "failed") return [];
  const refused = Object.entries(status.refused).map(([key, reason]) => `${fieldLabel(key, t)}: ${reason}`);
  return status.message ? [status.message, ...refused] : refused;
}

/**
 * Where every Settings change reports its save. The live region stays mounted
 * so a screen reader hears each change of state; Retry moves focus to it, as
 * the button itself goes away.
 */
export function SaveStatusLine({
  status,
  onRetry,
  onKeepMine,
  onDiscardMine,
}: {
  status: SaveStatus;
  onRetry: () => void;
  /** For lists changed elsewhere: save this page's version over them, or drop it. */
  onKeepMine: () => void;
  onDiscardMine: () => void;
}) {
  const { t } = useTranslation();
  const statusRef = useRef<HTMLSpanElement>(null);
  const settle = (action: () => void) => () => {
    statusRef.current?.focus();
    action();
  };
  return (
    <div className="flex items-center gap-2">
      <span ref={statusRef} tabIndex={-1} role="status" className="flex min-h-touch items-center gap-1 text-xs">
        {status.kind === "saving" && <span className="text-muted">{t("settings.autosave.saving")}</span>}
        {status.kind === "saved" && (
          <>
            <Icon name="done" className="text-success" />
            <span className="text-muted">{t("settings.autosave.saved")}</span>
          </>
        )}
        {status.kind === "failed" && (
          <>
            <Icon name="error" className="text-danger" />
            <span className="font-medium text-danger">{t("settings.autosave.failed")}</span>
          </>
        )}
        {status.kind === "changedElsewhere" && (
          <>
            <Icon name="warning" className="text-warning" />
            <span className="font-medium text-text">{t("settings.autosave.notSaved")}</span>
          </>
        )}
      </span>
      {status.kind === "failed" && (
        <ActionButton variant="ghost" size="sm" onClick={settle(onRetry)}>
          {t("errors.retry")}
        </ActionButton>
      )}
      {status.kind === "changedElsewhere" && (
        <>
          <ActionButton variant="ghost" size="sm" onClick={settle(onKeepMine)}>
            {t("settings.autosave.keepMine")}
          </ActionButton>
          <ActionButton variant="quiet" size="sm" onClick={settle(onDiscardMine)}>
            {t("settings.autosave.discardMine")}
          </ActionButton>
        </>
      )}
    </div>
  );
}

/** Why the save failed, under the header, until it succeeds: a refused field by its label. */
export function SaveFailureReason({ status }: { status: SaveStatus }) {
  const { t } = useTranslation();
  const reasons = failureReasons(status, t);
  if (reasons.length === 0) return null;
  return (
    <div role="alert" className="space-y-1 pt-1 pb-1 text-xs leading-5 text-danger">
      {reasons.map((reason) => (
        <p key={reason}>{reason}</p>
      ))}
    </div>
  );
}
