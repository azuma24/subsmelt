import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "../../i18n";
import { ActionButton } from "../../ui/primitives";
import { Icon } from "../../ui/Icon";
import { ExtractSubtitlesDialog } from "./ExtractSubtitlesDialog";
import type { FileSelection } from "./useFileSelection";

// In a phone's single row of actions a button scrolls out of view rather than squeezing its label.
const KEEP_WIDTH = "shrink-0 whitespace-nowrap";

interface SelectionBarProps {
  selection: FileSelection;
  /** The files the list shows, all of which the bar's checkbox picks. */
  total: number;
  /** The queue is idle: Run starts it with the selection alone. */
  canRun: boolean;
  /** The element that takes focus when the bar closes while it has it. */
  focusOnClose: string;
}

/**
 * What the picked files have waiting, failed or fixable by rule, and what can
 * be done to all of it at once. Beside the list from tablet width up; on a
 * phone it sits above the tab bar, in reach of a thumb, while files are
 * picked. Its status line stays mounted, so the count and the clearing are
 * both announced.
 */
export function SelectionBar({ selection, total, canRun, focusOnClose }: SelectionBarProps) {
  const { t } = useTranslation();
  const count = selection.rows.length;
  const [opened, setOpened] = useState(false);
  if (count > 0 && !opened) setOpened(true);
  const { waiting, failed, fixable } = selection;
  const details = [
    waiting.length > 0 && t("library.selection.waiting", { count: waiting.length }),
    failed.length > 0 && t("library.selection.failed", { count: failed.length }),
    fixable.length > 0 && t("library.selection.fixable", { count: fixable.length }),
  ].filter(Boolean);
  const summary = t("library.selection.summary", { count });
  const status = count > 0 ? [summary, ...details].join(" · ") : opened ? t("library.selection.cleared") : "";

  return (
    // A query container from tablet width up only: on a phone the bar is fixed to the screen, and a
    // container around it would pin it to the toolbar instead.
    <div className="md:@container">
      <p role="status" aria-live="polite" className="sr-only">
        {status}
      </p>
      {count > 0 && (
        <Bar
          selection={selection}
          all={count === total}
          total={total}
          canRun={canRun}
          summary={summary}
          details={
            details.length > 0 || selection.transcribable || selection.extractable.length > 0
              ? details.join(" · ")
              : t("library.selection.nothing")
          }
          focusOnClose={focusOnClose}
        />
      )}
    </div>
  );
}

function Bar({
  selection,
  all,
  total,
  canRun,
  summary,
  details,
  focusOnClose,
}: {
  selection: FileSelection;
  all: boolean;
  total: number;
  canRun: boolean;
  summary: string;
  details: string;
  focusOnClose: string;
}) {
  const { t } = useTranslation();
  const bar = useRef<HTMLElement>(null);
  const checkRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (checkRef.current) checkRef.current.indeterminate = !all;
  }, [all]);
  // Runs before the bar leaves the page: a focused control in it would otherwise drop focus to the body.
  useLayoutEffect(() => {
    const node = bar.current;
    return () => {
      if (node?.contains(document.activeElement)) document.getElementById(focusOnClose)?.focus({ preventScroll: true });
    };
  }, [focusOnClose]);
  const { waiting, failed, fixable, extractable, busy } = selection;
  const [extracting, setExtracting] = useState(false);

  return (
    <section
      ref={bar}
      aria-label={t("library.selection.label")}
      className="fixed inset-x-0 bottom-[calc(var(--spacing-tabbar)+env(safe-area-inset-bottom))] z-30 flex flex-wrap items-center gap-y-1 border-t border-accent-line bg-surface py-2 pr-2 shadow-2 animate-slide-up md:static md:z-auto md:border-t-0 md:border-b md:border-border md:bg-accent-soft md:pr-4 md:shadow-none md:animate-none"
    >
      <label className="flex min-h-touch w-12 shrink-0 cursor-pointer items-center justify-center">
        <input
          ref={checkRef}
          type="checkbox"
          checked={all}
          onChange={all ? selection.clear : selection.pickAll}
          aria-label={t("library.selection.selectAll", { count: total })}
          className="h-4 w-4 accent-accent"
        />
      </label>
      <p className="min-w-0 flex-1 text-sm">
        <span className="font-medium text-text">{summary}</span>
        {details && <span className="text-muted">{` · ${details}`}</span>}
      </p>
      {(waiting.length > 0 ||
        failed.length > 0 ||
        fixable.length > 0 ||
        extractable.length > 0 ||
        selection.transcribable > 0) && (
        <div
          data-scroll-strip
          className="order-last flex basis-full gap-2 overflow-x-auto pl-3 md:flex-wrap @max-2xl:pl-12 @2xl:order-none @2xl:basis-auto @2xl:overflow-visible @2xl:pl-2"
        >
          {selection.transcribable > 0 && (
            <ActionButton
              size="sm"
              variant="ghost"
              className={KEEP_WIDTH}
              busy={busy}
              onClick={() => void selection.transcribe()}
            >
              {t("library.bulk.transcribe", { count: selection.transcribable })}
            </ActionButton>
          )}
          {waiting.length > 0 && canRun && (
            <ActionButton
              size="sm"
              variant="ghost"
              className={KEEP_WIDTH}
              busy={busy}
              onClick={() => void selection.run()}
            >
              {t("library.selection.run")}
            </ActionButton>
          )}
          {waiting.length > 0 && (
            <ActionButton
              size="sm"
              variant="ghost"
              className={KEEP_WIDTH}
              busy={busy}
              onClick={() => void selection.runNext()}
            >
              {t("dashboard.action.runNext")}
            </ActionButton>
          )}
          {failed.length > 0 && (
            <ActionButton
              size="sm"
              variant="ghost"
              className={KEEP_WIDTH}
              busy={busy}
              onClick={() => void selection.retry()}
            >
              <Icon name="retry" />
              {t("library.panel.retry")}
            </ActionButton>
          )}
          {fixable.length > 0 && (
            <ActionButton
              size="sm"
              variant="ghost"
              className={KEEP_WIDTH}
              busy={busy}
              onClick={() => void selection.fixQuality()}
            >
              <Icon name="flag" />
              {t("library.selection.fixQuality")}
            </ActionButton>
          )}
          {extractable.length > 0 && (
            <ActionButton
              size="sm"
              variant="ghost"
              className={KEEP_WIDTH}
              busy={busy}
              onClick={() => setExtracting(true)}
            >
              {t("library.extract.open")}
            </ActionButton>
          )}
          {waiting.length > 0 && (
            <ActionButton
              size="sm"
              variant="danger"
              className={KEEP_WIDTH}
              busy={busy}
              onClick={() => void selection.remove()}
            >
              {/* The full label once the bar has room for every action on one line. */}
              <span className="@2xl:hidden">{t("library.selection.removeConfirm")}</span>
              <span className="hidden @2xl:inline">{t("library.panel.removeFromQueue")}</span>
            </ActionButton>
          )}
        </div>
      )}
      <button
        type="button"
        onClick={selection.clear}
        aria-label={t("library.selection.clear")}
        title={t("library.selection.clear")}
        className="ml-1 inline-flex min-h-touch min-w-touch shrink-0 items-center justify-center rounded-sm text-muted transition-colors duration-fast hover:bg-surface-raised hover:text-text"
      >
        <Icon name="close" />
      </button>
      {extracting && (
        <ExtractSubtitlesDialog
          target={{ videos: extractable }}
          onClose={() => setExtracting(false)}
          onStarted={selection.clear}
        />
      )}
    </section>
  );
}
