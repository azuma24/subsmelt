import { type CleanupLine, isRestorable } from "../../../shared/transcript-cleanup";
import { useTranslation } from "../../i18n";
import { formatTimecode } from "../../lib";
import { type ChangedSpan, changedSpans } from "./cleanup-diff";
import { TONE } from "./LanguageChip";

const TERM = "w-12 shrink-0 pt-0.5 text-xs text-faint";
const TEXT = "min-w-0 whitespace-pre-wrap break-words";
const MARK = {
  del: "rounded-[3px] bg-danger-soft text-danger line-through decoration-1",
  ins: "rounded-[3px] bg-success-soft font-medium text-success no-underline",
} as const;

function Marked({ span, as: Mark }: { span: ChangedSpan; as: keyof typeof MARK }) {
  return (
    <>
      {span.head}
      {span.changed && <Mark className={MARK[Mark]}>{span.changed}</Mark>}
      {span.tail}
    </>
  );
}

export function CleanupChangeRow({ line }: { line: CleanupLine }) {
  const { t } = useTranslation();
  const spans = changedSpans(line.before, line.after);
  const changedSince = !isRestorable(line);
  return (
    <div className="grid gap-x-4 gap-y-2 border-b border-border-subtle px-4 py-3 md:grid-cols-[8rem_minmax(0,1fr)] md:px-6">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 md:flex-col md:items-start">
        <span className="font-mono text-sm font-medium text-text">{`#${line.index}`}</span>
        <span className="font-mono text-xs text-faint">{formatTimecode(line.start)}</span>
        {changedSince && (
          <span
            className={`inline-flex min-h-5 items-center whitespace-nowrap rounded-full border px-2 text-xs ${TONE.warning}`}
          >
            {t("cleanupChanges.changedSince")}
          </span>
        )}
      </div>
      <dl className="min-w-0 space-y-1 text-sm">
        <div className="flex gap-3">
          <dt className={TERM}>{t("cleanupChanges.before")}</dt>
          <dd className={`${TEXT} text-muted`}>
            <Marked span={spans.before} as="del" />
          </dd>
        </div>
        <div className="flex gap-3">
          <dt className={TERM}>{t("cleanupChanges.after")}</dt>
          <dd className={`${TEXT} ${changedSince ? "text-muted" : "text-text"}`}>
            <Marked span={spans.after} as="ins" />
          </dd>
        </div>
        {changedSince && (
          <div className="flex gap-3">
            <dt className={TERM}>{t("cleanupChanges.now")}</dt>
            <dd className={`${TEXT} text-text`}>{line.now}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}
