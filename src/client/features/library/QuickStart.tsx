import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "../../i18n";
import { Icon } from "../../ui/Icon";
import type { setupState } from "./setup-state";

const SETUP_DISMISSED_KEY = "subsmelt_setup_dismissed";

function readDismissed(): boolean {
  try {
    return localStorage.getItem(SETUP_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

function persistDismissed() {
  try {
    localStorage.setItem(SETUP_DISMISSED_KEY, "1");
  } catch {
    /* storage unavailable: the checklist just comes back next visit */
  }
}

/** One next step. The header owns Scan, the empty library explains sources and the queue band runs jobs. */
export function QuickStart({ setup, hasDoneJob }: { setup: ReturnType<typeof setupState>; hasDoneJob: boolean }) {
  const { t } = useTranslation();
  const [dismissed, setDismissed] = useState(readDismissed);

  useEffect(() => {
    if (dismissed || !hasDoneJob) return;
    persistDismissed();
    setDismissed(true);
  }, [hasDoneJob, dismissed]);

  if (dismissed || hasDoneJob || (setup.connection && setup.targets)) return null;
  const done = [setup.connection, setup.targets, setup.media].filter(Boolean).length;
  return (
    <section
      aria-label={t("dashboard.quickStart.title")}
      className="flex items-center gap-2 border-b border-border bg-surface-raised pl-4 pr-2"
    >
      <div className="min-w-0 flex-1 py-2">
        <p className="text-xs text-muted">
          {t("dashboard.quickStart.title")} · {t("settings.setup.progress", { done, total: 3 })}
        </p>
        <p className="text-sm font-medium text-text">
          {t(setup.connection ? "dashboard.quickStart.tasksTitle" : "dashboard.quickStart.llmTitle")}
        </p>
      </div>
      <Link
        className="inline-flex min-h-touch max-w-[45%] items-center text-sm font-medium text-accent hover:underline"
        to={setup.connection ? "/settings/languages" : "/settings"}
      >
        {t(setup.connection ? "dashboard.quickStart.openTranslations" : "dashboard.quickStart.openSettings")}
      </Link>
      <button
        type="button"
        aria-label={t("dashboard.quickStart.dismiss")}
        onClick={() => {
          persistDismissed();
          setDismissed(true);
        }}
        className="inline-flex min-h-touch min-w-touch items-center justify-center rounded-sm text-muted hover:bg-surface-highlight hover:text-text"
      >
        <Icon name="close" />
      </button>
    </section>
  );
}
