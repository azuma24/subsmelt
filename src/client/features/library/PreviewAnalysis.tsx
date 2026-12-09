import { useMemo, useState } from "react";
import { useTranslation } from "../../i18n";

function splitAnalysisSections(analysis: string) {
  const plotMatch = analysis.match(/###\s*📝\s*Plot Summary([\s\S]*?)###\s*📚\s*Glossary/i);
  const glossaryMatch = analysis.match(/###\s*📚\s*Glossary([\s\S]*)$/i);
  const plot = plotMatch?.[1]?.trim() || "";
  const glossary = glossaryMatch?.[1]?.trim() || "";
  return { plot, glossary };
}

/** The analysis the translation was made with, folded to one line until opened, with its parts to copy. */
export function PreviewAnalysis({
  analysis,
  onCopy,
}: {
  analysis: string;
  onCopy: (text: string, successMessage: string) => void;
}) {
  const { t } = useTranslation();
  const [showAnalysis, setShowAnalysis] = useState(false);
  const { plot, glossary } = useMemo(() => splitAnalysisSections(analysis), [analysis]);
  // First body line of the analysis (headings skipped) as the collapsed teaser.
  const analysisHint = useMemo(
    () =>
      analysis
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line && !line.startsWith("#")) || "",
    [analysis],
  );
  return (
    <div className="mx-4 mt-4 rounded-md border border-border bg-surface-raised">
      {/* Collapsed by default: the analysis can run to hundreds of
            lines and used to push every cue row below the fold. */}
      <button
        type="button"
        onClick={() => setShowAnalysis((v) => !v)}
        aria-expanded={showAnalysis}
        className="flex w-full flex-col gap-1 px-4 py-3 text-left"
      >
        <span className="flex w-full items-center justify-between gap-3">
          <span className="text-xs uppercase tracking-wide text-faint">{t("dashboard.preview.analysisTitle")}</span>
          <span className="shrink-0 text-xs text-accent">
            {showAnalysis ? t("dashboard.preview.hideAnalysis") : t("dashboard.preview.showAnalysis")}
          </span>
        </span>
        {!showAnalysis && analysisHint && (
          <span className="block w-full truncate text-xs text-muted">{analysisHint}</span>
        )}
      </button>
      {showAnalysis && (
        <div className="border-t border-border px-4 pb-4 pt-3">
          <pre className="max-h-[40vh] overflow-y-auto whitespace-pre-wrap text-xs text-text leading-relaxed">
            {analysis}
          </pre>
          <div className="mt-3 flex flex-wrap gap-2 text-xs">
            <button
              type="button"
              onClick={() => onCopy(analysis, t("dashboard.preview.copiedContext"))}
              className="rounded-sm bg-surface-raised px-2 py-1 text-text"
            >
              {t("dashboard.preview.copyContext")}
            </button>
            <button
              type="button"
              onClick={() => onCopy(plot || "", t("dashboard.preview.copiedPlot"))}
              className="rounded-sm bg-surface-raised px-2 py-1 text-text"
            >
              {t("dashboard.preview.copyPlot")}
            </button>
            <button
              type="button"
              onClick={() => onCopy(glossary || "", t("dashboard.preview.copiedGlossary"))}
              className="rounded-sm bg-surface-raised px-2 py-1 text-text"
            >
              {t("dashboard.preview.copyGlossary")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
