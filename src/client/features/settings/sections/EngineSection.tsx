import { useTranslation } from "../../../i18n";
import { Accordion, ActionButton, TextArea } from "../../../ui/primitives";
import { CommittedField } from "../committed-input";
import { str } from "../../../lib/settings-value";
import { ToggleRow } from "./shared";
import { ReviewPassField } from "./ReviewPassField";
import { useIsMobile } from "../../../hooks";
import { useConfirm } from "../../../ui/ConfirmModal";
import { SETTINGS } from "../../../../shared/settings";
import { DEFAULT_PARALLEL_CHUNKS } from "../settings-model";

interface EngineSectionProps {
  settings: Record<string, unknown>;
  updateAndSave: (key: string, value: unknown) => void;
  updateAndSaveDebounced: (key: string, value: unknown) => void;
}

/**
 * Translation Engine. The prompt saves once its typing pauses, each number when
 * it is committed, each toggle and choice at once.
 *
 * The "Prompt" accordion is the section's primary content and stays open by
 * default; "Advanced" is collapsed, matching Sources and Speech-to-Text.
 */
export function EngineSection({ settings, updateAndSave, updateAndSaveDebounced }: EngineSectionProps) {
  const isMobile = useIsMobile();
  const { t } = useTranslation();
  const { confirm } = useConfirm();
  const defaultPrompt = str(settings._default_prompt);

  const resetPrompt = async () => {
    if (str(settings.prompt) === defaultPrompt) return;
    const ok = await confirm({
      title: t("settings.translationEngine.resetPromptTitle"),
      message: t("settings.translationEngine.resetPromptMessage"),
      confirmLabel: t("common.reset"),
      danger: true,
    });
    if (ok) updateAndSave("prompt", defaultPrompt);
  };

  return (
    <div data-testid="primary-content" className="space-y-4">
      <Accordion
        title={t("settings.promptSection")}
        variant="inline"
        className="border-t border-border-subtle"
        defaultOpen
      >
        <div className="space-y-4">
          <div>
            <div className="mb-1 flex flex-wrap items-center justify-between gap-x-3">
              <span className="text-xs font-medium text-muted">{t("settings.translationEngine.systemPrompt")}</span>
              <ActionButton size="sm" variant="ghost" onClick={() => void resetPrompt()} disabled={!defaultPrompt}>
                {t("common.reset")}
              </ActionButton>
            </div>
            <TextArea
              ariaLabel={t("settings.translationEngine.systemPrompt")}
              value={str(settings.prompt)}
              onChange={(value) => updateAndSaveDebounced("prompt", value)}
              rows={isMobile ? 8 : 12}
              mono
            />
          </div>
        </div>
      </Accordion>
      <Accordion title={t("settings.advanced")} variant="inline" className="border-t border-border-subtle">
        <div className="space-y-4">
          <div className="grid gap-x-4 gap-y-3 md:grid-cols-2 xl:grid-cols-3">
            <CommittedField
              label={t("settings.translationEngine.contextWindow")}
              value={str(settings.context_window, "5")}
              onCommit={(v) => updateAndSave("context_window", v)}
              help={t("settings.translationEngine.contextWindowHint")}
              type="number"
              min={0}
              max={100}
            />
            <CommittedField
              label={t("settings.translationEngine.parallelChunks")}
              value={str(settings.parallel_chunks, DEFAULT_PARALLEL_CHUNKS)}
              onCommit={(v) => updateAndSave("parallel_chunks", v)}
              help={`${t("settings.translationEngine.parallelChunksHint")} ${t("settings.connections.parallelChunksOverrideHint")}`}
              type="number"
              min={SETTINGS.parallel_chunks.min}
              max={SETTINGS.parallel_chunks.max}
            />
            <CommittedField
              label={t("settings.translationEngine.requestTimeout")}
              value={str(settings.request_timeout_s, "300")}
              onCommit={(v) => updateAndSave("request_timeout_s", v)}
              help={t("settings.translationEngine.requestTimeoutHint")}
              type="number"
              min={10}
              max={7200}
            />
          </div>
          <ToggleRow
            title={t("settings.translationEngine.refinePass")}
            description={t("settings.translationEngine.refinePassHint")}
            checked={settings.refine_pass === "1"}
            onChange={(checked) => updateAndSave("refine_pass", checked ? "1" : "0")}
          />
          <ToggleRow
            title={t("settings.translationEngine.titleSidecar")}
            description={t("settings.translationEngine.titleSidecarHint")}
            checked={settings.title_sidecar === "1"}
            onChange={(checked) => updateAndSave("title_sidecar", checked ? "1" : "0")}
          />
          <ToggleRow
            title={t("settings.translationEngine.transcriptCleanup")}
            description={t("settings.translationEngine.transcriptCleanupHint")}
            checked={settings.transcript_cleanup === "1"}
            onChange={(checked) => updateAndSave("transcript_cleanup", checked ? "1" : "0")}
          />
          <ToggleRow
            title={t("settings.translationEngine.qualityChecks")}
            description={t("settings.translationEngine.qualityChecksHint")}
            checked={settings.quality_checks === "1"}
            onChange={(checked) => updateAndSave("quality_checks", checked ? "1" : "0")}
          />
          <ReviewPassField settings={settings} updateAndSave={updateAndSave} />
        </div>
      </Accordion>
    </div>
  );
}
