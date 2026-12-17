import { useId } from "react";
import { useTranslation } from "../../i18n";
import type { LogCategoryCounts } from "../../types";
import { categorySegments, LEVEL_SWATCH, sharePct } from "./log-charts";

const NAMED_CATEGORIES = new Set(["scan", "translate", "queue", "system", "youtube"]);

export function useCategoryName() {
  const { t } = useTranslation();
  return (category: string) => (NAMED_CATEGORIES.has(category) ? t(`logs.category.${category}`) : category);
}

interface LogCategoryBarsProps {
  categories: LogCategoryCounts[];
  selected: string;
  onPick: (category: string) => void;
}

/** One row per category, busiest first; each bar splits into its levels so the error share shows. */
export function LogCategoryBars({ categories, selected, onPick }: LogCategoryBarsProps) {
  const { t } = useTranslation();
  const headingId = useId();
  const nameOf = useCategoryName();
  const maxTotal = Math.max(1, ...categories.map((c) => c.total));

  return (
    <section aria-labelledby={headingId} className="min-w-0 rounded-md border border-border bg-surface p-4">
      <h3 id={headingId} className="mb-2 text-sm font-semibold text-text">
        {t("logs.overview.byCategory")}
      </h3>
      <ul className="flex flex-col">
        {categories.map((c) => (
          <li key={c.category}>
            <button
              type="button"
              aria-pressed={selected === c.category}
              onClick={() => onPick(c.category)}
              className={`grid min-h-touch w-full grid-cols-[minmax(0,6rem)_minmax(0,1fr)_auto] items-center gap-3 rounded-sm px-2 text-left transition-colors duration-fast hover:bg-surface-raised ${
                selected === c.category ? "bg-accent-soft" : ""
              }`}
            >
              <span className="truncate text-xs text-text">{nameOf(c.category)}</span>
              <span className="flex h-2 min-w-0 gap-0.5" aria-hidden="true">
                {categorySegments(c, maxTotal).map((s) => (
                  <span
                    key={s.level}
                    className={`h-full min-w-px last:rounded-r-full ${LEVEL_SWATCH[s.level]}`}
                    style={{ width: `${s.widthPct}%` }}
                  />
                ))}
              </span>
              <span className="text-right text-xs text-muted">
                <span className="font-mono tabular-nums text-text">{c.total.toLocaleString()}</span>
                {" · "}
                {t("logs.overview.errorShare", { share: sharePct(c.error, c.total) })}
              </span>
              <span className="sr-only">
                {t("logs.overview.levelCounts", {
                  errors: c.error.toLocaleString(),
                  warnings: c.warn.toLocaleString(),
                  info: c.info.toLocaleString(),
                })}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
