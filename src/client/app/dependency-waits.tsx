import { Link } from "react-router-dom";
import type { Dependency, DependencyWaitStatus } from "../../shared/dependency-wait";
import { type TFunction, useTranslation } from "../i18n";
import { Icon } from "../ui/Icon";

const LABEL_KEYS: Record<Dependency, string> = {
  whisper: "app.waitingForWhisper",
  llm: "app.queueWaitingForConnection",
};

/** "Waiting for Whisper backend" or "Waiting for an LLM connection". */
export function waitLabel(wait: DependencyWaitStatus, t: TFunction): string {
  return t(LABEL_KEYS[wait.dependency]);
}

function clock(ms: number, language: string): string {
  return new Date(ms).toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit" });
}

/** The cause, when the wait began, and when the dependency is asked next, as one line. */
export function waitDetail(wait: DependencyWaitStatus, t: TFunction, language: string): string {
  return [
    t(`app.waitCause.${wait.cause}`),
    t("app.waitSince", { time: clock(wait.since, language) }),
    wait.nextTryAt === null ? t("app.waitAsking") : t("app.waitNextTry", { time: clock(wait.nextTryAt, language) }),
  ].join(" · ");
}

interface DependencyWaitLinesProps {
  waits: DependencyWaitStatus[];
  /** The wait the line above already names, whose own line then leaves its name out. */
  named?: Dependency;
}

/** One line per dependency that work waits for, with its cause and last error, and the notice a long outage gets. */
export function DependencyWaitLines({ waits, named }: DependencyWaitLinesProps) {
  const { t, i18n } = useTranslation();
  if (waits.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1 pb-2">
      {waits.map((wait) => (
        <li key={wait.dependency} className="flex min-w-0 flex-col gap-1">
          <div className="flex min-h-7 min-w-0 flex-wrap items-center gap-x-3">
            <span
              aria-hidden="true"
              className={`h-2 w-2 shrink-0 rounded-full ${wait.dependency === named ? "" : "bg-warning"}`}
            />
            {wait.dependency !== named && <span className="text-sm font-medium text-text">{waitLabel(wait, t)}</span>}
            <span className="min-w-0 text-xs text-muted">{waitDetail(wait, t, i18n.language)}</span>
            <span className="min-w-0 truncate font-mono text-xs text-muted" title={wait.lastError}>
              {wait.lastError}
            </span>
          </div>
          {wait.engines.includes("convert") && (
            <div className="flex flex-wrap items-center gap-x-3">
              <span className="min-w-0 text-xs text-muted">{t("app.convertWaits")}</span>
              <Link
                to="/convert"
                className="inline-flex min-h-touch shrink-0 items-center text-xs font-medium text-accent hover:underline"
              >
                {t("app.openConvert")}
              </Link>
            </div>
          )}
          {wait.noticeAt !== null && (
            <div
              role="alert"
              className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-sm border border-warning-line bg-warning-soft px-3 py-2"
            >
              <Icon name="warning" className="shrink-0 text-warning" />
              <span className="min-w-0 flex-1 basis-64 text-sm text-text">
                {t(`app.waitNotice.${wait.dependency}`)}
              </span>
              <Link
                to="/settings"
                className="inline-flex min-h-touch shrink-0 items-center text-sm font-medium text-accent hover:underline"
              >
                {t("app.openSettings")}
              </Link>
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}
