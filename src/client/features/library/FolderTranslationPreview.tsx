import type { ReactNode } from "react";
import { useTranslation } from "../../i18n";
import { formatCost, formatTokens } from "../../lib/format";
import type {
  FolderTranslationEstimate,
  FolderTranslationPreview as Preview,
  FolderTranslationSkips,
} from "../../../shared/translation-batches";
import { sourceLanguageName } from "../folders/folder-model";

export function translationCount(preview: Preview): number {
  const { sidecar, fallback, embedded } = preview.translate;
  return sidecar + fallback + embedded;
}

const SKIP_KEYS: (keyof FolderTranslationSkips)[] = [
  "alreadyTarget",
  "alreadyQueued",
  "noSubtitle",
  "pictureOnly",
  "notWritable",
];

function Row({ label, value, muted = false }: { label: string; value: number; muted?: boolean }) {
  const { i18n } = useTranslation();
  return (
    <div className={`flex items-baseline justify-between gap-4 py-1 text-sm ${muted ? "text-muted" : "text-text"}`}>
      <dt>{label}</dt>
      <dd className="m-0 font-mono text-xs tabular-nums">{value.toLocaleString(i18n.language)}</dd>
    </div>
  );
}

function EstimateLine({ estimate }: { estimate: FolderTranslationEstimate }) {
  const { t, i18n } = useTranslation();
  const tokens = estimate.inputTokens + estimate.outputTokens;
  const { budget } = estimate;
  const left = budget ? Math.max(0, budget.monthlyTokens - budget.monthTokens) : null;
  const over = left !== null && tokens > left;
  return (
    <div className="mt-3 space-y-1 border-t border-border pt-3 text-xs text-muted">
      <p className="m-0">
        {t(estimate.costUsd === null ? "library.translateFolder.estimate" : "library.translateFolder.estimateCost", {
          tokens: formatTokens(tokens),
          cost: formatCost(estimate.costUsd),
        })}{" "}
        {t(
          estimate.basis === "history"
            ? "library.translateFolder.estimateHistory"
            : "library.translateFolder.estimateGuess",
        )}
      </p>
      {budget && left !== null && (
        <p role={over ? "alert" : undefined} className={`m-0 ${over ? "font-medium text-warning" : ""}`}>
          {t(over ? "library.translateFolder.overBudget" : "library.translateFolder.fitsBudget", {
            left: left.toLocaleString(i18n.language),
            budget: budget.monthlyTokens.toLocaleString(i18n.language),
          })}
        </p>
      )}
    </div>
  );
}

function PreviewSkeleton({ videos }: { videos: number | null }) {
  const { t, i18n } = useTranslation();
  return (
    <div>
      <p className="m-0 mt-2 text-sm text-muted">
        {videos
          ? t("library.translateFolder.checking", { count: videos, n: videos.toLocaleString(i18n.language) })
          : t("library.translateFolder.checkingFolder")}
      </p>
      <div aria-hidden="true" className="mt-3 space-y-3 motion-safe:animate-pulse">
        <div className="h-8 w-40 rounded-sm bg-surface-highlight" />
        {[0, 1, 2, 3].map((row) => (
          <div key={row} className="flex justify-between gap-4">
            <div className="h-3 w-48 rounded-sm bg-surface-highlight" />
            <div className="h-3 w-10 rounded-sm bg-surface-highlight" />
          </div>
        ))}
      </div>
    </div>
  );
}

interface FolderTranslationPreviewProps {
  preview: Preview | undefined;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  targetLanguageName: string | null;
  videosInScope: number | null;
}

export function FolderTranslationPreview({
  preview,
  loading,
  error,
  onRetry,
  targetLanguageName,
  videosInScope,
}: FolderTranslationPreviewProps) {
  const { t, i18n } = useTranslation();
  const sourceName =
    preview?.source.kind === "language" ? sourceLanguageName(preview.source.language, i18n.language) : null;

  let body: ReactNode;
  if (targetLanguageName === null) {
    body = <p className="m-0 mt-2 text-sm text-muted">{t("library.translateFolder.pickLanguage")}</p>;
  } else if (error) {
    body = (
      <div role="alert" className="mt-2 space-y-2 text-sm">
        <p className="m-0 text-danger">{t("library.translateFolder.previewFailed", { error })}</p>
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex min-h-touch items-center rounded-sm border border-border px-3 text-sm text-text hover:bg-surface-raised"
        >
          {t("errors.retry")}
        </button>
      </div>
    );
  } else if (loading || !preview) {
    body = <PreviewSkeleton videos={videosInScope} />;
  } else {
    const total = translationCount(preview);
    const skips = SKIP_KEYS.filter((key) => preview.skip[key] > 0);
    body = (
      <>
        <p className="m-0 mt-2 flex flex-wrap items-baseline gap-2">
          <span className="text-2xl font-semibold text-text">{total.toLocaleString(i18n.language)}</span>
          <span className="text-base text-text">
            {total === 0
              ? t(preview.extract > 0 ? "library.translateFolder.onlyExtract" : "library.translateFolder.nothing")
              : t("library.translateFolder.willTranslate", { count: total })}
          </span>
        </p>
        {total + preview.extract === 0 && (
          <p className="m-0 mt-1 text-sm text-muted">{t("library.translateFolder.nothingHelp")}</p>
        )}
        {total + preview.extract > 0 && (
          <dl className="m-0 mt-2 border-t border-border pt-1">
            {preview.translate.sidecar > 0 && (
              <Row
                label={
                  sourceName
                    ? t("library.translateFolder.fromRule", { lang: sourceName })
                    : t("library.translateFolder.fromFile")
                }
                value={preview.translate.sidecar}
              />
            )}
            {preview.translate.fallback > 0 && (
              <Row
                label={t("library.translateFolder.fromFallback", { lang: sourceName ?? "" })}
                value={preview.translate.fallback}
              />
            )}
            {preview.translate.embedded > 0 && (
              <Row label={t("library.translateFolder.fromTrack")} value={preview.translate.embedded} />
            )}
            {preview.extract > 0 && (
              <Row label={t("library.translateFolder.extract", { lang: targetLanguageName })} value={preview.extract} />
            )}
          </dl>
        )}
        {skips.length > 0 && (
          <>
            <h3 className="m-0 mt-3 text-xs font-semibold text-muted">{t("library.translateFolder.skipped")}</h3>
            <dl className="m-0">
              {skips.map((key) => (
                <Row
                  key={key}
                  muted
                  label={t(`library.translateFolder.skip.${key}`, { lang: targetLanguageName })}
                  value={preview.skip[key]}
                />
              ))}
            </dl>
          </>
        )}
        {total > 0 && <EstimateLine estimate={preview.estimate} />}
      </>
    );
  }

  return (
    <section aria-labelledby="translate-folder-preview" className="rounded-md border border-border p-4">
      <h2 id="translate-folder-preview" className="m-0 text-sm font-semibold text-muted">
        {t("library.translateFolder.preview")}
      </h2>
      <div aria-live="polite">{body}</div>
    </section>
  );
}
