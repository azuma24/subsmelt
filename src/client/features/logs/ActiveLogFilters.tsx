import { useTranslation } from "../../i18n";
import { Icon } from "../../ui/Icon";
import { useCategoryName } from "./LogCategoryBars";
import { type LogListFilter, sliceLabel } from "./log-charts";

/** The chart-driven filters on the list, each removable on its own. */
export function ActiveLogFilters({
  filter,
  onChange,
}: {
  filter: LogListFilter;
  onChange: (next: LogListFilter) => void;
}) {
  const { t, i18n } = useTranslation();
  const nameOf = useCategoryName();
  const chips = [
    filter.slice && {
      key: "time",
      label: t("logs.filter.time", { range: sliceLabel(filter.slice, i18n.language) }),
      clear: { ...filter, slice: null },
    },
    filter.category && {
      key: "category",
      label: t("logs.filter.category", { name: nameOf(filter.category) }),
      clear: { ...filter, category: "" },
    },
    filter.problem && {
      key: "message",
      label: t("logs.filter.message", { message: filter.problem.sample }),
      clear: { ...filter, problem: null },
    },
  ].filter((chip) => !!chip);
  if (chips.length === 0) return null;

  return (
    <ul aria-label={t("logs.filter.active")} className="flex flex-wrap gap-2">
      {chips.map((chip) => (
        <li key={chip.key} className="min-w-0 max-w-full">
          <button
            type="button"
            onClick={() => onChange(chip.clear)}
            aria-label={t("logs.filter.remove", { filter: chip.label })}
            className="inline-flex min-h-touch max-w-full items-center gap-2 rounded-full border border-accent-line bg-accent-soft px-3 text-xs font-medium text-accent transition-colors duration-fast hover:bg-surface-highlight"
          >
            <span className="truncate">{chip.label}</span>
            <Icon name="close" />
          </button>
        </li>
      ))}
    </ul>
  );
}
