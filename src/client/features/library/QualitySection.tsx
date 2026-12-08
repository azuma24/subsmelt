import { useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { QUALITY_KINDS, type QualityFixResult, type QualityKind, type QualityKindCount } from "../../../shared/quality";
import { ApiError, fixJobQuality } from "../../api";
import { useFinishedJobPreview, useSettingsQuery } from "../../hooks";
import { type TFunction, useTranslation } from "../../i18n";
import { str } from "../../lib/settings-value";
import type { Job } from "../../types";
import { useConfirm } from "../../ui/ConfirmModal";
import { ActionButton } from "../../ui/primitives";
import { InlineError } from "../../ui/QueryState";
import { useToast } from "../../ui/Toast";
import { TONE } from "./LanguageChip";

const HEADING = "mb-1 text-xs font-semibold uppercase tracking-wide text-faint";
const CHIP = `inline-flex min-h-5 items-center rounded-full border px-2 text-xs ${TONE.warning}`;
const SKELETON = "bg-surface-highlight motion-safe:animate-pulse";

const total = (counts: readonly QualityKindCount[], pick: (entry: QualityKindCount) => number) =>
  counts.reduce((sum, entry) => sum + pick(entry), 0);

/** What each kind's flags that no rule clears need instead, one sentence per kind. */
const manualSteps = (t: TFunction, counts: readonly QualityKindCount[]) =>
  counts.flatMap(({ kind, count, fixable }) =>
    count > fixable ? [{ kind, text: t(`qualityChecks.manual.${kind}`, { count: count - fixable }) }] : [],
  );

export function QualitySection({ job }: { job: Job }) {
  const settings = useSettingsQuery().data;
  if (job.status !== "done" || str(settings?.quality_checks) !== "1") return null;
  return <QualityCheck job={job} />;
}

function QualityCheck({ job }: { job: Job }) {
  const { t } = useTranslation();
  const preview = useFinishedJobPreview(job.id);
  const report = preview.data?.quality;
  const region = useRef<HTMLElement>(null);
  // The Fix button goes away once nothing is left to fix; focus on it would drop to the page and out of the drawer.
  const keepFocus = () => {
    if (region.current?.contains(document.activeElement)) region.current.focus({ preventScroll: true });
  };
  const loading = preview.isPending || (!report && preview.isFetching);
  if (preview.data && !report && !loading) return null;
  return (
    <section ref={region} tabIndex={-1} aria-busy={loading} className="outline-none">
      <div className={HEADING}>{t("qualityChecks.title")}</div>
      {loading ? (
        <QualitySkeleton />
      ) : !report ? (
        <InlineError
          message={t("qualityChecks.loadFailed")}
          onRetry={() => void preview.refetch()}
          retrying={preview.isFetching}
        />
      ) : report.status === "missing_output" ? (
        <p className="text-sm text-muted">{t("qualityChecks.missingOutput")}</p>
      ) : report.status === "unsupported_format" ? (
        <p className="text-sm text-muted">{t("qualityChecks.notApplicable")}</p>
      ) : report.counts.length === 0 ? (
        <p className="text-sm text-text">{t("qualityChecks.none")}</p>
      ) : (
        <QualityFlags job={job} counts={report.counts} onFixed={keepFocus} />
      )}
    </section>
  );
}

function QualitySkeleton() {
  const { t } = useTranslation();
  return (
    <div className="flex min-h-touch flex-wrap items-center gap-2">
      <span className="sr-only">{t("qualityChecks.checking")}</span>
      <span aria-hidden="true" className="flex flex-1 gap-1">
        <span className={`h-5 w-24 rounded-full ${SKELETON}`} />
        <span className={`h-5 w-20 rounded-full ${SKELETON}`} />
      </span>
      <span aria-hidden="true" className={`h-touch w-16 rounded-sm ${SKELETON}`} />
    </div>
  );
}

// Fix asks for every kind, the same fix the server ran to count what it clears.
function QualityFlags({ job, counts, onFixed }: { job: Job; counts: QualityKindCount[]; onFixed: () => void }) {
  const { t } = useTranslation();
  const fix = useQualityFix(job, onFixed);
  const flagged = total(counts, (entry) => entry.count);
  const fixable = total(counts, (entry) => entry.fixable);
  const summary =
    fixable === 0
      ? t("qualityChecks.noneFixable", { count: flagged })
      : fixable === flagged
        ? t("qualityChecks.fixableAll", { count: flagged })
        : t("qualityChecks.fixableSome", { fixable, total: flagged });
  const steps = manualSteps(t, counts);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <ul className="flex flex-1 flex-wrap gap-1">
          {counts.map(({ kind, count }) => (
            <li key={kind} className={CHIP}>
              {t(`qualityChecks.count.${kind}`, { count })}
            </li>
          ))}
        </ul>
        {fixable > 0 && (
          <ActionButton variant="ghost" size="sm" busy={fix.isPending} onClick={() => void fix.run([...QUALITY_KINDS])}>
            {t(fix.isPending ? "qualityChecks.fixing" : "qualityChecks.fix")}
          </ActionButton>
        )}
      </div>
      <p className="text-sm text-text">{summary}</p>
      {steps.length > 0 && (
        <ul className="space-y-1 text-xs text-muted">
          {steps.map(({ kind, text }) => (
            <li key={kind}>{text}</li>
          ))}
        </ul>
      )}
      {fix.error && <InlineError message={fix.error} />}
    </div>
  );
}

function useQualityFix(job: Job, onFixed: () => void) {
  const { t } = useTranslation();
  const { confirm } = useConfirm();
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (kinds: QualityKind[]) => fixJobQuality(job.id, kinds),
    onSuccess: (result) => {
      onFixed();
      const steps = manualSteps(t, result.remaining);
      addToast(fixedMessage(t, result), steps.length > 0 ? "info" : "success", { persistent: steps.length > 0 });
      void queryClient.invalidateQueries({ queryKey: ["job-preview", job.id] });
    },
  });
  const run = async (kinds: QualityKind[]) => {
    const file = job.output_path.split("/").pop() || job.output_path;
    const confirmed = await confirm({
      title: t("qualityChecks.confirmTitle"),
      message: t("qualityChecks.confirmMessage", { file }),
      confirmLabel: t("qualityChecks.fix"),
    });
    if (confirmed) mutation.mutate(kinds);
  };
  return { run, isPending: mutation.isPending, error: mutation.error ? fixError(t, mutation.error) : null };
}

/** The toast after a Fix: what changed, then what each kind still flagged needs instead. */
export function fixedMessage(t: TFunction, result: QualityFixResult): string {
  const lead = result.fixed > 0 ? t("qualityChecks.fixed", { count: result.fixed }) : t("qualityChecks.nothingFixed");
  return [lead, ...manualSteps(t, result.remaining).map((step) => step.text)].join(" ");
}

function fixError(t: TFunction, error: Error): string {
  if (!(error instanceof ApiError)) return t("qualityChecks.fixFailed");
  return error.code === "output_in_use" ? t("qualityChecks.ownerConflict") : error.message;
}
