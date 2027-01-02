import { useId } from "react";
import type { ExtractionStatus } from "../../../shared/embedded-subtitles";
import * as api from "../../api";
import { useMutationWithInvalidation } from "../../hooks";
import { useTranslation } from "../../i18n";
import { ActionButton } from "../../ui/primitives";

/** The queue band's line while subtitles are copied out of videos. */
export function ExtractionLine({ status }: { status: ExtractionStatus }) {
  const { t, i18n } = useTranslation();
  const progressId = useId();
  const cancel = useMutationWithInvalidation(() => api.cancelExtractions());
  const format = (n: number) => n.toLocaleString(i18n.language);
  const settled = status.done + status.failed;
  return (
    <div className="flex min-h-touch flex-wrap items-center gap-x-3 gap-y-1 border-t border-border py-1">
      <span className="shrink-0 rounded-full border border-accent-line bg-accent-soft px-2 text-xs font-medium text-accent">
        {t("library.extract.tag")}
      </span>
      <progress id={progressId} max={Math.max(status.total, 1)} value={settled} className="meter w-24 shrink-0" />
      <label htmlFor={progressId} className="shrink-0 text-xs text-muted tabular-nums">
        {t("library.extract.progress", { done: format(settled), count: status.total, total: format(status.total) })}
        {status.failed > 0 && ` · ${t("library.batch.failed", { count: status.failed, n: format(status.failed) })}`}
      </label>
      <span className="min-w-0 flex-1 basis-48 truncate text-xs text-muted" title={status.running.join("\n")}>
        {status.running.join(", ")}
      </span>
      <ActionButton variant="danger" size="sm" busy={cancel.isPending} onClick={() => cancel.mutate()}>
        {t("library.embedded.cancel")}
      </ActionButton>
    </div>
  );
}
