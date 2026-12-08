import { useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { QUALITY_KINDS, type QualityFixResult, type QualityKind } from "../../../shared/quality";
import { ApiError, fixJobQuality } from "../../api";
import { useFinishedJobPreview, useSettingsQuery } from "../../hooks";
import { type TFunction, useTranslation } from "../../i18n";
import { str } from "../../lib/settings-value";
import type { Job, PreviewLine } from "../../types";
import { useConfirm } from "../../ui/ConfirmModal";
import { ActionButton } from "../../ui/primitives";
import { InlineError } from "../../ui/QueryState";
import { useToast } from "../../ui/Toast";
import { TONE } from "./LanguageChip";

const HEADING = "mb-1 text-xs font-semibold uppercase tracking-wide text-faint";
const CHIP = `inline-flex min-h-5 items-center rounded-full border px-2 text-xs ${TONE.warning}`;
const SKELETON = "bg-surface-highlight motion-safe:animate-pulse";
// Fixing these moves cue end times, and the bilingual download needs the source's cue times.
const TIMING_KINDS: ReadonlySet<QualityKind> = new Set(["cps", "overlap", "short"]);
// The server's 409 when another job owns the output or this one is translating it; it carries no code.
const OUTPUT_OWNER_CONFLICT = "This output belongs to another job or is being translated";

interface KindCount {
  kind: QualityKind;
  count: number;
}

/** Null when the lines carry no flags at all: the server checks only finished SRT and VTT outputs. */
function countFlags(lines: readonly PreviewLine[]): KindCount[] | null {
  if (!lines.some((line) => line.flags !== undefined)) return null;
  const counts = new Map<QualityKind, number>();
  for (const flag of lines.flatMap((line) => line.flags ?? [])) counts.set(flag.kind, (counts.get(flag.kind) ?? 0) + 1);
  return QUALITY_KINDS.flatMap((kind) => {
    const count = counts.get(kind);
    return count ? [{ kind, count }] : [];
  });
}

export function QualitySection({ job }: { job: Job }) {
  const settings = useSettingsQuery().data;
  if (job.status !== "done" || str(settings?.quality_checks) !== "1") return null;
  return <QualityCheck job={job} />;
}

function QualityCheck({ job }: { job: Job }) {
  const { t } = useTranslation();
  const preview = useFinishedJobPreview(job.id);
  const counts = preview.data ? countFlags(preview.data.lines) : null;
  const region = useRef<HTMLElement>(null);
  // The Fix button goes away once nothing is left to fix; focus on it would drop to the page and out of the drawer.
  const keepFocus = () => {
    if (region.current?.contains(document.activeElement)) region.current.focus({ preventScroll: true });
  };
  return (
    <section ref={region} tabIndex={-1} aria-busy={preview.isPending} className="outline-none">
      <div className={HEADING}>{t("qualityChecks.title")}</div>
      {preview.isPending ? (
        <QualitySkeleton total={job.quality_flags} />
      ) : !preview.data ? (
        <InlineError
          message={t("qualityChecks.loadFailed")}
          onRetry={() => void preview.refetch()}
          retrying={preview.isFetching}
        />
      ) : !counts ? (
        <p className="text-sm text-muted">{t("qualityChecks.notApplicable")}</p>
      ) : counts.length === 0 ? (
        <p className="text-sm text-text">{t("qualityChecks.none")}</p>
      ) : (
        <QualityFlags job={job} counts={counts} onFixed={keepFocus} />
      )}
    </section>
  );
}

function QualitySkeleton({ total }: { total: number | null }) {
  const { t } = useTranslation();
  return (
    <div className="flex min-h-touch flex-wrap items-center gap-2">
      <span className="sr-only">{t("qualityChecks.checking")}</span>
      {typeof total === "number" && (
        <span className="text-sm text-text">{t("qualityChecks.total", { count: total })}</span>
      )}
      <span aria-hidden="true" className="flex flex-1 gap-1">
        <span className={`h-5 w-24 rounded-full ${SKELETON}`} />
        <span className={`h-5 w-20 rounded-full ${SKELETON}`} />
      </span>
      <span aria-hidden="true" className={`h-touch w-16 rounded-sm ${SKELETON}`} />
    </div>
  );
}

function QualityFlags({ job, counts, onFixed }: { job: Job; counts: KindCount[]; onFixed: () => void }) {
  const { t } = useTranslation();
  const fix = useQualityFix(job, onFixed);
  const kinds = counts.map((entry) => entry.kind);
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
        <ActionButton variant="ghost" size="sm" busy={fix.isPending} onClick={() => void fix.run(kinds)}>
          {t(fix.isPending ? "qualityChecks.fixing" : "qualityChecks.fix")}
        </ActionButton>
      </div>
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
      addToast(fixedMessage(t, result), result.remaining > 0 ? "info" : "success");
      void queryClient.invalidateQueries({ queryKey: ["job-preview", job.id] });
      void queryClient.invalidateQueries({ queryKey: ["jobs"] });
    },
  });
  const run = async (kinds: QualityKind[]) => {
    const file = job.output_path.split("/").pop() || job.output_path;
    const message = [t("qualityChecks.confirmMessage", { file })];
    if (kinds.some((kind) => TIMING_KINDS.has(kind))) message.push(t("qualityChecks.confirmBilingual"));
    const confirmed = await confirm({
      title: t("qualityChecks.confirmTitle"),
      message: message.join("\n\n"),
      confirmLabel: t("qualityChecks.fix"),
    });
    if (confirmed) mutation.mutate(kinds);
  };
  return { run, isPending: mutation.isPending, error: mutation.error ? fixError(t, mutation.error) : null };
}

function fixedMessage(t: TFunction, { fixed, remaining }: QualityFixResult): string {
  const fixedText = t("qualityChecks.fixed", { count: fixed });
  return remaining > 0 ? `${fixedText} ${t("qualityChecks.remaining", { count: remaining })}` : fixedText;
}

function fixError(t: TFunction, error: Error): string {
  if (!(error instanceof ApiError)) return t("qualityChecks.fixFailed");
  return error.status === 409 && error.message === OUTPUT_OWNER_CONFLICT
    ? t("qualityChecks.ownerConflict")
    : error.message;
}
