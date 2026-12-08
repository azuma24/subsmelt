import { type ReactNode, useRef, useState } from "react";
import type { LoadState } from "../hooks";
import { useTranslation } from "../i18n";
import { getErrorMessage } from "../lib";
import { ActionButton } from "./primitives";
import { Icon } from "./Icon";

// Shared presentational components for surfacing React Query loading/error
// states consistently across pages. Purely presentational — callers wire these
// to their own query state (isLoading/isError/refetch).

export function PageLoading({ label }: { label?: string }) {
  const { t } = useTranslation();
  return (
    <div className="flex min-h-[160px] flex-col items-center justify-center gap-3 px-6 py-12 text-center">
      <span className="h-6 w-6 animate-spin rounded-full border-2 border-border border-t-accent" aria-hidden="true" />
      <p className="text-sm leading-6 text-faint">{label ?? t("errors.loading")}</p>
    </div>
  );
}

export function PageError({ message, onRetry }: { message?: string; onRetry?: () => void }) {
  const { t } = useTranslation();
  return (
    <div role="alert" className="flex min-h-[160px] flex-col items-center justify-center gap-3 px-6 py-12 text-center">
      <Icon name="warning" size={20} className="text-warning" />
      <p className="text-sm leading-6 text-muted">{message ?? t("errors.loadFailed")}</p>
      {onRetry && (
        <ActionButton variant="ghost" size="sm" onClick={onRetry}>
          {t("errors.retry")}
        </ActionButton>
      )}
    </div>
  );
}

export function InlineError({
  message,
  onRetry,
  retrying = false,
}: {
  message?: string;
  onRetry?: () => void;
  retrying?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-danger-line bg-danger-soft px-3 py-1 text-xs leading-6 text-danger"
    >
      <span className="min-w-0 flex-1 break-words">{message ?? t("errors.loadFailed")}</span>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          disabled={retrying}
          className="inline-flex min-h-touch shrink-0 items-center rounded-sm border border-danger-line bg-transparent px-3 text-xs font-medium text-danger transition-colors hover:bg-danger-soft disabled:cursor-wait disabled:opacity-70"
        >
          {retrying ? t("errors.retrying") : t("errors.retry")}
        </button>
      )}
    </div>
  );
}

/**
 * One query's part of a page, in whichever state the query is: its skeleton,
 * its error with Retry, or its content with any refresh error above it.
 * Assistive technology hears it as busy while it loads. Retry moves focus to
 * the region itself, because the button may give way to the content.
 */
export function LoadRegion({
  id,
  state,
  label,
  skeleton,
  loadFailed,
  refreshFailed,
  onRetry,
  className = "",
  errorClassName,
  children,
}: {
  state: LoadState;
  label: string;
  skeleton: ReactNode;
  loadFailed: (message: string) => string;
  refreshFailed: (message: string) => string;
  onRetry: () => Promise<unknown>;
  className?: string;
  errorClassName?: string;
  children: ReactNode;
  /** For a control elsewhere on the page that hands focus to the region. */
  id?: string;
}) {
  const { t } = useTranslation();
  const region = useRef<HTMLDivElement>(null);
  const [retrying, setRetrying] = useState(false);
  const busy = state.kind === "loading" || retrying || (state.kind === "ready" && state.placeholder);
  const retry = () => {
    region.current?.focus({ preventScroll: true });
    setRetrying(true);
    void onRetry().finally(() => setRetrying(false));
  };
  return (
    <div
      ref={region}
      id={id}
      role="group"
      aria-label={label}
      aria-busy={busy}
      tabIndex={-1}
      className={`outline-none ${className}`}
    >
      <span role="status" className="sr-only">
        {busy ? t("errors.loading") : ""}
      </span>
      {state.kind !== "loading" && state.error && (
        <div className={errorClassName}>
          <InlineError
            message={(state.kind === "failed" ? loadFailed : refreshFailed)(getErrorMessage(state.error))}
            onRetry={retry}
            retrying={retrying}
          />
        </div>
      )}
      {state.kind === "loading" ? skeleton : state.kind === "ready" && children}
    </div>
  );
}
