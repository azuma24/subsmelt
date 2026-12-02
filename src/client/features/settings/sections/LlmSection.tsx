import { useTranslation } from "../../../i18n";
import { Accordion } from "../../../ui/primitives";
import { str } from "../../../lib/settings-value";
import { ConnectionsPanel } from "../ConnectionsPanel";
import { DEFAULT_TEMPERATURE } from "../settings-model";
import { labelCls } from "./shared";

type ToastFn = (message: string, type: "success" | "error" | "info") => void;

interface LlmSectionProps {
  settings: Record<string, unknown>;
  /** Autosaving writer (debounced) — every field in this section autosaves. */
  updateAndSaveDebounced: (key: string, value: unknown) => void;
  addToast: ToastFn;
}

/**
 * LLM Connections. Every control here autosaves through
 * `updateAndSaveDebounced` — nothing in this section waits for the topbar Save.
 */
export function LlmSection({ settings, updateAndSaveDebounced, addToast }: LlmSectionProps) {
  const { t } = useTranslation();
  const temperature = str(settings.temperature, DEFAULT_TEMPERATURE);
  return (
    <>
      <ConnectionsPanel settings={settings} update={updateAndSaveDebounced} addToast={addToast} />
      {/* Temperature moved to Advanced accordion per Phase 3 spec */}
      <Accordion title={t("settings.advanced")}>
        <div className="md:max-w-[320px]">
          <label className={labelCls}>
            {t("settings.llmConnection.temperatureLabel")}: <span className="font-mono text-accent">{temperature}</span>
          </label>
          <input
            type="range"
            min="0"
            max="2"
            step="0.1"
            aria-label={t("settings.llmConnection.temperatureLabel")}
            value={temperature}
            onChange={(e) => updateAndSaveDebounced("temperature", e.target.value)}
            className="w-full accent-accent min-h-touch md:min-h-0"
          />
          <p className="mt-2 text-xs leading-relaxed text-faint">{t("settings.llmConnection.temperatureHelp")}</p>
          <p className="mt-2 text-xs leading-relaxed text-faint">{t("settings.connections.temperatureOverrideHint")}</p>
        </div>
      </Accordion>
    </>
  );
}
