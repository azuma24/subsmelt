import { useTranslation } from "../../i18n";
import type { TaskStatus } from "../../types";
import { Icon } from "../../ui/Icon";
import { languageState, type LanguageState } from "./library-model";
import { languageStatusDisplay } from "./task-status";

export type ChipTone = "success" | "muted" | "warning" | "accent" | "danger";

export const TONE: Record<ChipTone, string> = {
  success: "border-transparent bg-success-soft text-success",
  muted: "border-dashed border-border text-muted",
  warning: "border-transparent bg-warning-soft text-warning",
  accent: "border-transparent bg-accent-soft text-accent",
  danger: "border-transparent bg-danger-soft text-danger",
};

const LANGUAGE_TONE: Record<LanguageState, ChipTone> = {
  done: "success",
  missing: "muted",
  queued: "warning",
  translating: "accent",
  error: "danger",
};

/**
 * A target language and its status, with the percentage done while it
 * translates. The glyph is the only status cue, so it carries the label.
 */
export function LanguageChip({ task, status, progress }: { task: TaskStatus; status: string; progress?: number }) {
  const { t } = useTranslation();
  const { icon, labelKey } = languageStatusDisplay(task, status);
  return (
    <span
      className={`inline-flex h-5 items-center gap-1 rounded-full border px-2 font-mono text-xs ${TONE[LANGUAGE_TONE[languageState(status)]]}`}
    >
      {icon && <Icon name={icon} label={labelKey ? t(labelKey) : status} />}
      {task.langCode}
      {progress !== undefined && <span className="tabular-nums">{`${progress}%`}</span>}
    </span>
  );
}
