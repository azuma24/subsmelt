import { useId, type ReactNode } from "react";
import { useTranslation } from "../../i18n";
import type { YoutubeNamedFiles } from "../../types";

export function Tag({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex items-center whitespace-nowrap rounded-full border border-border px-2 text-xs leading-5 text-muted">
      {children}
    </span>
  );
}

export type CountTone = "ok" | "run" | "bad" | "neutral";

const COUNT_TONE: Record<CountTone, string> = {
  ok: "border-success-line text-success",
  run: "border-accent-line text-accent",
  bad: "border-danger-line text-danger",
  neutral: "border-border text-muted",
};

interface CountChipProps {
  n: number;
  label: string;
  tone?: CountTone;
  /** Makes the chip a button, with a full-height hit target around the same pill. */
  onClick?: () => void;
}

export function CountChip({ n, label, tone = "neutral", onClick }: CountChipProps) {
  const chip = (
    <span
      className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 text-xs leading-6 ${COUNT_TONE[tone]} ${onClick ? "transition-colors group-hover:bg-surface-raised" : ""}`}
    >
      <b className="font-semibold tabular-nums">{n}</b> {label}
    </span>
  );
  if (!onClick) return chip;
  return (
    <button type="button" onClick={onClick} className="group inline-flex min-h-touch items-center rounded-full">
      {chip}
    </button>
  );
}

export type BannerTone = "warn" | "bad" | "info";

const BANNER_TONE: Record<BannerTone, { box: string; glyph: string }> = {
  warn: { box: "border-warning-line bg-warning-soft text-warning", glyph: "!" },
  bad: { box: "border-danger-line bg-danger-soft text-danger", glyph: "✕" },
  info: { box: "border-accent-line bg-accent-soft text-accent", glyph: "i" },
};

export function Banner({
  tone,
  title,
  children,
  action,
  glyph,
  role = tone === "info" ? "status" : "alert",
}: {
  tone: BannerTone;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  glyph?: string;
  /** Defaults by tone; a warning that is not urgent can be a status. */
  role?: "status" | "alert";
}) {
  const style = BANNER_TONE[tone];
  return (
    <div role={role} className={`flex flex-wrap items-start gap-3 rounded-md border px-4 py-3 ${style.box}`}>
      <span
        aria-hidden="true"
        className="mt-1 flex h-5 min-w-6 shrink-0 items-center justify-center rounded-full border border-current px-1 text-xs font-semibold"
      >
        {glyph ?? style.glyph}
      </span>
      <p className="min-w-0 flex-1 text-sm leading-6 text-text">
        <strong className="font-semibold">{title}</strong>
        {children && <> {children}</>}
      </p>
      {action}
    </div>
  );
}

/** A row of mutually exclusive buttons. Each option may carry a second, smaller line. */
export function Segmented<T extends string>({
  labelId,
  value,
  options,
  onChange,
}: {
  labelId: string;
  value: T;
  options: { value: T; label: string; hint?: string; disabled?: boolean }[];
  onChange: (value: T) => void;
}) {
  return (
    <div role="group" aria-labelledby={labelId} className="flex flex-wrap gap-2">
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={selected}
            disabled={option.disabled}
            onClick={() => onChange(option.value)}
            className={`flex min-h-touch flex-1 basis-[120px] flex-col items-start justify-center rounded-sm border px-3 py-2 text-left text-sm leading-5 transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${selected ? "border-accent bg-accent-soft font-medium text-text" : "border-border bg-surface-raised text-muted hover:text-text"}`}
          >
            {option.label}
            {option.hint && <small className="text-xs font-normal text-faint">{option.hint}</small>}
          </button>
        );
      })}
    </div>
  );
}

export function NamedFileList({ label, files }: { label: string; files: YoutubeNamedFiles }) {
  const { t } = useTranslation();
  const labelId = useId();
  const more = files.count - files.names.length;
  return (
    <div className="space-y-1">
      <p id={labelId} className="text-sm leading-6 text-text">
        {label}
      </p>
      <ul aria-labelledby={labelId} className="space-y-1 font-mono text-xs leading-5 text-muted">
        {files.names.map((name) => (
          <li key={name} className="[overflow-wrap:anywhere]">
            {name}
          </li>
        ))}
        {more > 0 && <li className="font-sans">{t("youtube.folderMove.moreFiles", { count: more })}</li>}
      </ul>
    </div>
  );
}
