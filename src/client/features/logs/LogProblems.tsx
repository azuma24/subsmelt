import { useId } from "react";
import { useTranslation } from "../../i18n";
import { relativeTime } from "../../lib";
import type { LogProblem } from "../../types";
import { Icon } from "../../ui/Icon";
import { useCategoryName } from "./LogCategoryBars";

interface LogProblemsProps {
  problems: LogProblem[];
  selectedPattern: string | null;
  onPick: (problem: LogProblem) => void;
}

/** The errors and warnings that keep coming back, most frequent first. */
export function LogProblems({ problems, selectedPattern, onPick }: LogProblemsProps) {
  const { t } = useTranslation();
  const headingId = useId();
  const nameOf = useCategoryName();

  return (
    <section aria-labelledby={headingId} className="min-w-0 rounded-md border border-border bg-surface p-4">
      <h3 id={headingId} className="mb-2 text-sm font-semibold text-text">
        {t("logs.overview.problems")}
      </h3>
      {problems.length === 0 ? (
        <p className="py-4 text-xs text-faint">{t("logs.overview.noProblems")}</p>
      ) : (
        <ol className="flex flex-col">
          {problems.map((p) => (
            <li key={`${p.level}:${p.pattern}`}>
              <button
                type="button"
                aria-pressed={selectedPattern === p.pattern}
                onClick={() => onPick(p)}
                className={`flex min-h-touch w-full items-start gap-3 rounded-sm px-2 py-2 text-left transition-colors duration-fast hover:bg-surface-raised ${
                  selectedPattern === p.pattern ? "bg-accent-soft" : ""
                }`}
              >
                <span
                  className={`mt-0.5 inline-flex min-w-20 shrink-0 items-center gap-1 text-xs font-medium ${
                    p.level === "error" ? "text-danger" : "text-warning"
                  }`}
                >
                  <Icon name={p.level === "error" ? "error" : "warning"} />
                  {t(`logs.level.${p.level}`)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="line-clamp-2 break-words font-mono text-xs text-text">{p.sample}</span>
                  <span className="mt-1 block text-xs text-faint">
                    {t("logs.overview.problemMeta", { category: nameOf(p.category), when: relativeTime(p.lastSeen) })}
                  </span>
                </span>
                <span className="shrink-0 font-mono text-sm font-semibold tabular-nums text-text">
                  {t("logs.overview.times", { n: p.count.toLocaleString() })}
                </span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
