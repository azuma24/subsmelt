import { useCallback, useEffect, useId, useReducer, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "../../i18n";
import * as api from "../../api";
import { useSSE } from "../../hooks";
import { getErrorMessage } from "../../lib";
import { Icon } from "../../ui/Icon";
import { FORM_CONTROL_CLS, FORM_LABEL_CLS } from "../../ui/form-classes";
import type { BenchmarkPreview, BenchmarkStep } from "../../../shared/benchmark";
import { SETTINGS } from "../../../shared/settings";
import { useCommittedInput } from "./committed-input";
import {
  type BenchmarkState,
  INITIAL_BENCHMARK,
  benchmarkProgress,
  benchmarkReducer,
  parseBenchmarkEvent,
} from "./benchmark-model";

const RANGE = SETTINGS.parallel_chunks;
const button =
  "inline-flex min-h-touch items-center justify-center gap-2 rounded-sm px-4 text-sm font-medium transition-colors duration-fast disabled:cursor-not-allowed disabled:opacity-45";
const secondary = `${button} border border-border bg-surface text-text hover:bg-surface-raised`;
const primary = `${button} bg-accent text-accent-text hover:brightness-110`;

/** An emptied field clears the override; a typed number is rounded into the range the server accepts. */
function parallelChunksFromInput(value: string): number | undefined {
  const parsed = value.trim() ? Math.round(Number(value)) : Number.NaN;
  if (!Number.isFinite(parsed)) return undefined;
  return Math.min(RANGE.max, Math.max(RANGE.min, parsed));
}

interface ParallelChunksFieldProps {
  value: number | undefined;
  /** The global parallel_chunks, which applies while the connection sets none. */
  globalValue: string;
  onChange: (value: number | undefined) => void;
  connectionLabel: string;
  /** What Find maximum sends: the card as it is now, saved or not. */
  request: api.ConnectionRequest;
  /** The card shows a new address whose key is not entered yet, so there is nothing to benchmark. */
  waitingForKey: boolean;
}

/** A connection's own parallel chunks, with a benchmark that finds what its server handles. */
export function ParallelChunksField({
  value,
  globalValue,
  onChange,
  connectionLabel,
  request,
  waitingForKey,
}: ParallelChunksFieldProps) {
  const { t } = useTranslation();
  const inputId = useId();
  const helpId = useId();
  const [benchmarkOpen, setBenchmarkOpen] = useState(false);
  const input = useCommittedInput(value === undefined ? "" : String(value), (typed) =>
    onChange(parallelChunksFromInput(typed)),
  );

  return (
    <div>
      <label htmlFor={inputId} className={FORM_LABEL_CLS}>
        {t("settings.connections.parallelChunks")}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <input
          id={inputId}
          type="number"
          inputMode="numeric"
          min={RANGE.min}
          max={RANGE.max}
          step={1}
          {...input}
          onChange={(e) => input.onChange(e.target.value)}
          placeholder={t("settings.connections.parallelChunksPlaceholder", { value: globalValue })}
          aria-describedby={helpId}
          className={`${FORM_CONTROL_CLS} md:max-w-[160px]`}
        />
        {value !== undefined && (
          <button
            type="button"
            onClick={() => onChange(undefined)}
            className="min-h-touch shrink-0 rounded-sm border border-border bg-surface px-3 text-xs text-muted hover:text-text"
          >
            {t("settings.connections.parallelChunksClear")}
          </button>
        )}
        <button
          type="button"
          onClick={() => setBenchmarkOpen(true)}
          disabled={!request.model || waitingForKey}
          className="min-h-touch shrink-0 rounded-sm border border-border bg-surface px-3 text-xs text-muted hover:text-text disabled:cursor-not-allowed disabled:opacity-45"
        >
          {t("settings.connections.findMaximum")}
        </button>
      </div>
      <p id={helpId} className="mt-1 text-xs leading-6 text-faint">
        {t("settings.connections.parallelChunksHelp")}
      </p>
      <BenchmarkDialog
        open={benchmarkOpen}
        onClosed={() => setBenchmarkOpen(false)}
        connectionLabel={connectionLabel}
        request={request}
        onUse={onChange}
      />
    </div>
  );
}

function BenchmarkDialog({
  open,
  onClosed,
  connectionLabel,
  request,
  onUse,
}: {
  open: boolean;
  onClosed: () => void;
  connectionLabel: string;
  request: api.ConnectionRequest;
  onUse: (value: number) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    if (open) dialogRef.current?.showModal();
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onClose={onClosed}
      className="m-auto max-h-[calc(100dvh-32px)] w-[calc(100vw-32px)] max-w-160 rounded-md border border-border bg-surface p-0 text-text shadow-2"
    >
      {open && (
        <BenchmarkRun
          titleId={titleId}
          connectionLabel={connectionLabel}
          request={request}
          onClose={() => dialogRef.current?.close()}
          onUse={(n) => {
            onUse(n);
            dialogRef.current?.close();
          }}
        />
      )}
    </dialog>
  );
}

/** Owns one benchmark: starts it, follows its events, and cancels it when the dialog goes away mid-run. */
function BenchmarkRun({
  titleId,
  connectionLabel,
  request,
  onClose,
  onUse,
}: {
  titleId: string;
  connectionLabel: string;
  request: api.ConnectionRequest;
  onClose: () => void;
  onUse: (value: number) => void;
}) {
  const [state, dispatch] = useReducer(benchmarkReducer, INITIAL_BENCHMARK);
  const preview = useQuery({
    queryKey: ["benchmark-preview", request.provider, request.endpoint, request.model, request.connectionId],
    queryFn: ({ signal }) => api.previewBenchmark(request, { signal }),
    retry: false,
    staleTime: 30_000,
  });

  useSSE(
    useCallback((type, data) => {
      if (type !== "connection:benchmark") return;
      const event = parseBenchmarkEvent(data);
      if (event) dispatch({ type: "event", event });
    }, []),
  );

  // Closing the dialog, by Esc or Close, must not leave the server under test.
  const running = state.phase === "running";
  const runningRef = useRef(running);
  runningRef.current = running;
  useEffect(
    () => () => {
      if (runningRef.current) void api.cancelBenchmark().catch(() => {});
    },
    [],
  );

  const start = async () => {
    // crypto.randomUUID needs a secure context, and SubSmelt is often opened over plain http on a LAN.
    const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    dispatch({ type: "started", runId, plan: preview.data?.plan ?? [] });
    try {
      await api.startBenchmark({ ...request, runId });
    } catch (error) {
      dispatch({ type: "failed", message: getErrorMessage(error) });
    }
  };

  const cancel = () => {
    dispatch({ type: "cancelled" });
    void api.cancelBenchmark().catch(() => {});
  };

  return (
    <BenchmarkView
      titleId={titleId}
      connectionLabel={connectionLabel}
      state={state}
      preview={preview.isPending ? undefined : (preview.data ?? null)}
      onStart={start}
      onCancel={cancel}
      onClose={onClose}
      onRetry={() => dispatch({ type: "reset" })}
      onUse={onUse}
    />
  );
}

interface BenchmarkViewProps {
  titleId: string;
  connectionLabel: string;
  state: BenchmarkState;
  /** undefined while the server's limit is being read; null when it could not be read. */
  preview: BenchmarkPreview | null | undefined;
  onStart: () => void;
  /** Cancels the running benchmark and keeps the dialog open on what it measured. */
  onCancel: () => void;
  /** Closes the dialog, which also cancels a running benchmark. */
  onClose: () => void;
  onRetry: () => void;
  onUse: (value: number) => void;
}

/** Everything the dialog shows for one state of the benchmark. */
export function BenchmarkView({
  titleId,
  connectionLabel,
  state,
  preview,
  onStart,
  onCancel,
  onClose,
  onRetry,
  onUse,
}: BenchmarkViewProps) {
  const { t, i18n } = useTranslation();
  const progressId = useId();
  const max = preview?.plan.at(-1) ?? RANGE.max;
  const steps = state.phase === "ready" ? [] : state.steps;
  const progress = benchmarkProgress(state);
  const recommended = state.phase === "done" ? state.result.recommended : null;
  const recommendedStep = steps.find((step) => step.concurrency === recommended);
  const rate = (step: BenchmarkStep) =>
    `${step.tokensEstimated ? "~" : ""}${Math.round(step.tokensPerSecond).toLocaleString(i18n.language)}`;

  const status =
    state.phase === "running"
      ? state.current === null
        ? t("settings.connections.benchmark.starting")
        : t("settings.connections.benchmark.testing", { n: state.current })
      : state.phase === "done"
        ? t(`settings.connections.benchmark.stop_${state.result.stoppedBy}`)
        : state.phase === "cancelled"
          ? t("settings.connections.benchmark.cancelled")
          : state.phase === "error"
            ? t("settings.connections.benchmark.failed", { message: state.message })
            : "";

  return (
    <div className="flex max-h-[calc(100dvh-32px)] flex-col">
      <header className="flex items-start justify-between gap-4 border-b border-border px-6 pb-4 pt-6">
        <h1 id={titleId} className="m-0 text-lg font-semibold">
          {t("settings.connections.benchmark.title", { label: connectionLabel })}
        </h1>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
          className="inline-flex min-h-touch min-w-touch items-center justify-center rounded-sm text-muted hover:bg-surface-raised hover:text-text"
        >
          <Icon name="close" />
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 py-4">
        <p className="m-0 text-sm text-muted">{t("settings.connections.benchmark.intro", { max })}</p>
        <p className="m-0 text-sm">
          {preview === undefined
            ? t("settings.connections.benchmark.checkingLimit")
            : preview?.advertised
              ? t("settings.connections.benchmark.advertised", { ...preview.advertised })
              : t("settings.connections.benchmark.noAdvertised", { max })}
        </p>

        {state.phase !== "ready" && (
          <div className="flex flex-col gap-2">
            <label htmlFor={progressId} className="text-xs font-medium text-muted">
              {t("settings.connections.benchmark.progressLabel")}
            </label>
            <progress id={progressId} className="meter w-full" max={progress.max} value={progress.value} />
          </div>
        )}
        <p role="status" className={`m-0 text-sm ${state.phase === "error" ? "text-danger" : "text-text"}`}>
          {status}
        </p>

        {steps.length > 0 && (
          <table className="w-full border-collapse text-sm tabular-nums">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th scope="col" className="py-2 pr-3 font-medium">
                  {t("settings.connections.benchmark.colConcurrency")}
                </th>
                <th scope="col" className="py-2 pr-3 text-right font-medium">
                  {t("settings.connections.benchmark.colThroughput")}
                </th>
                <th scope="col" className="py-2 pr-3 text-right font-medium">
                  {t("settings.connections.benchmark.colLatency")}
                </th>
                <th scope="col" className="py-2 font-medium">
                  {t("settings.connections.benchmark.colStatus")}
                </th>
              </tr>
            </thead>
            <tbody>
              {steps.map((step) => (
                <tr
                  key={step.concurrency}
                  className={`border-b border-border ${step.concurrency === recommended ? "bg-accent-soft" : ""}`}
                >
                  <th scope="row" className="py-2 pr-3 text-left font-medium">
                    {step.concurrency}
                  </th>
                  <td className="py-2 pr-3 text-right">{rate(step)}</td>
                  <td className="py-2 pr-3 text-right">
                    {step.medianLatencyMs === null
                      ? "–"
                      : t("settings.connections.benchmark.seconds", {
                          value: (step.medianLatencyMs / 1000).toLocaleString(i18n.language, {
                            maximumFractionDigits: 1,
                            minimumFractionDigits: 1,
                          }),
                        })}
                  </td>
                  <td className={`py-2 ${step.status === "ok" ? "text-muted" : "text-danger"}`}>
                    {t(`settings.connections.benchmark.status_${step.status}`)}
                    {step.error && <span className="block truncate text-xs">{step.error}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {steps.some((step) => step.tokensEstimated) && (
          <p className="m-0 text-xs text-faint">{t("settings.connections.benchmark.estimated")}</p>
        )}

        {state.phase === "done" && (
          <p className="m-0 text-sm font-medium">
            {recommendedStep
              ? t("settings.connections.benchmark.recommended", {
                  n: recommendedStep.concurrency,
                  rate: rate(recommendedStep),
                })
              : t("settings.connections.benchmark.none")}
          </p>
        )}
      </div>

      <footer className="flex flex-wrap justify-end gap-2 border-t border-border px-6 pb-6 pt-4">
        {state.phase === "ready" && (
          <>
            <button type="button" onClick={onClose} className={secondary}>
              {t("settings.connections.benchmark.cancel")}
            </button>
            <button type="button" onClick={onStart} disabled={preview === undefined} className={primary}>
              {t("settings.connections.benchmark.start")}
            </button>
          </>
        )}
        {state.phase === "running" && (
          <button type="button" onClick={onCancel} className={secondary}>
            {t("settings.connections.benchmark.cancel")}
          </button>
        )}
        {(state.phase === "error" || state.phase === "cancelled") && (
          <>
            <button type="button" onClick={onClose} className={secondary}>
              {t("common.close")}
            </button>
            <button type="button" onClick={onRetry} className={primary}>
              {t("settings.connections.benchmark.tryAgain")}
            </button>
          </>
        )}
        {state.phase === "done" && (
          <>
            <button type="button" onClick={onClose} className={recommended === null ? primary : secondary}>
              {t("common.close")}
            </button>
            {recommended !== null && (
              <button type="button" onClick={() => onUse(recommended)} className={primary}>
                {t("settings.connections.benchmark.use", { n: recommended })}
              </button>
            )}
          </>
        )}
      </footer>
    </div>
  );
}
