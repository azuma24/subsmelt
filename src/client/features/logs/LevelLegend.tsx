import { useTranslation } from "../../i18n";
import { LEVEL_SWATCH, STACK_ORDER } from "./log-charts";

/** The level key shared by the volume and category charts, loudest first. */
export function LevelLegend() {
  const { t } = useTranslation();
  return (
    <ul className="flex items-center gap-4 text-xs text-muted">
      {STACK_ORDER.map((level) => (
        <li key={level} className="flex items-center gap-2">
          <span className={`h-3 w-3 ${LEVEL_SWATCH[level]}`} aria-hidden="true" />
          {t(`logs.level.${level}`)}
        </li>
      ))}
    </ul>
  );
}
