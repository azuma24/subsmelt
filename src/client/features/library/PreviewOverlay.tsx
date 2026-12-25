import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type TFunction, useTranslation } from "../../i18n";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useJobPreview, useIsMobile } from "../../hooks";
import { formatTimecode } from "../../lib";
import { copyText } from "../../lib/clipboard";
import { ModalShell } from "../../ui/ModalShell";
import { PageError, PageLoading } from "../../ui/QueryState";
import { useToast } from "../../ui/Toast";
import { useConfirm } from "../../ui/ConfirmModal";
import { ApiError, getBilingualJobDownload, jobDownloadUrl, saveJobCues } from "../../api";
import { type JobReviewFlag, offersSuggestion } from "../../../shared/review";
import type { JobPreview, PreviewLine } from "../../types";
import { IconButton } from "../../ui/primitives";
import { FixDialog } from "../corrections/FixDialog";
import { triggerDownload } from "../convert/download-outputs";
import { QualityFlagChips } from "./QualityFlagChips";
import { type FlagActionState, ReviewFlagNote } from "./ReviewFlagNote";
import { useReviewActions } from "./useReviewActions";
import { ApplyAllSuggestions } from "./ApplyAllSuggestions";
import { flaggedLineIndexes } from "./flagged-lines";
import { PreviewAnalysis } from "./PreviewAnalysis";
import { TranslatedTitle } from "./TranslatedTitle";
import { estimateJobEta, formatEta } from "./eta";

interface PreviewOverlayProps {
  jobId: number;
  previewSearch: string;
  setPreviewSearch: (v: string) => void;
  onClose: () => void;
}

/** The message for each reason the server refuses a line's edit (`edit_` and the reason in cue-edits.ts). */
const EDIT_REFUSED = new Map([
  ["edit_blank_line", "dashboard.preview.editBlankLine"],
  ["edit_timing_line", "dashboard.preview.editTimingLine"],
  ["edit_vtt_arrow", "dashboard.preview.editVttArrow"],
  ["edit_breaks_cue", "dashboard.preview.editBreaksCue"],
]);

function saveErrorMessage(t: TFunction, error: unknown): string {
  if (!(error instanceof ApiError)) return t("dashboard.preview.saveFailed");
  const refused = error.code === undefined ? undefined : EDIT_REFUSED.get(error.code);
  return refused ? t(refused, { line: error.line }) : error.message;
}

// Above this many cue rows we window the list; below it we render the list
// fully so small/filtered previews keep simple, fully-mounted behavior.
// Mirrors the VIRTUALIZE_THRESHOLD used by JobsTableDesktop.
const VIRTUALIZE_THRESHOLD = 200;
// Initial per-row height estimates (px). react-virtual measures real heights,
// so these only seed the first paint. Desktop rows are tight; mobile cards taller.
const DESKTOP_ROW_ESTIMATE = 40;
const MOBILE_ROW_ESTIMATE = 150;
// Shared grid template for the virtualized desktop rows so the windowed body
// stays column-aligned with the sticky header: # | TIME | ORIGINAL | TRANSLATED
const DESKTOP_GRID_COLS = "32px 96px minmax(0,1fr) minmax(0,1fr)";

/**
 * Shared edit context threaded through every render path (table / list /
 * virtualized). Edits live in a Map keyed by the STABLE cue index (line.index),
 * never by row position, so the windowed list and filters stay correct.
 */
interface EditCtx {
  readOnly: boolean;
  // Current edited value for a cue index, or undefined if unedited.
  getValue: (index: number) => string | undefined;
  // True when the cue's current value differs from the saved baseline.
  isDirty: (index: number) => boolean;
  onChange: (index: number, value: string) => void;
  placeholder: string;
  editedLabel: string;
  reviewFlag: (index: number) => JobReviewFlag | undefined;
  applyState: (index: number) => FlagActionState | undefined;
  applySuggestion: (flag: JobReviewFlag) => void;
  dismissFlag: (flag: JobReviewFlag, dismissed: boolean) => void;
}

export function PreviewOverlay({ jobId, previewSearch, setPreviewSearch, onClose }: PreviewOverlayProps) {
  const isMobile = useIsMobile();
  const { t } = useTranslation();
  const titleId = useId();
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const previewQuery = useJobPreview(jobId);
  const previewData = previewQuery.data;
  const previewLines = previewData?.lines;
  const isActive = previewData?.status === "translating";
  const readOnly = previewData?.status !== "done";
  const [showOnlyTranslated, setShowOnlyTranslated] = useState(false);
  const [showOnlyChanged, setShowOnlyChanged] = useState(false);
  const [showOnlyFlagged, setShowOnlyFlagged] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  // Pending edits keyed by stable cue index → new translated text. A save drops
  // the ones it wrote; text typed while it ran stays pending.
  const [edits, setEdits] = useState<Map<number, string>>(new Map());
  // A word selected in the cue list, offered to "Fix everywhere"; the dialog when open.
  const [selection, setSelection] = useState<CueSelection | null>(null);
  const [fix, setFix] = useState<CueSelection | null>(null);
  const [mobileSearchOpen, setMobileSearchOpen] = useState(Boolean(previewSearch));
  const searchId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  const searchToggleRef = useRef<HTMLButtonElement>(null);
  const showSearch = !isMobile || mobileSearchOpen || Boolean(previewSearch);

  useEffect(() => {
    if (isMobile && showSearch) searchRef.current?.focus();
  }, [isMobile, showSearch]);

  const closeSearch = () => {
    setPreviewSearch("");
    setMobileSearchOpen(false);
    searchToggleRef.current?.focus();
  };

  // Baseline translated text per cue index from the server. Used to decide
  // whether an edit actually differs from what's saved on disk.
  const baseline = useMemo(() => {
    const map = new Map<number, string>();
    for (const line of previewData?.lines || []) map.set(line.index, line.translated || "");
    return map;
  }, [previewData?.lines]);

  // Reset edit buffer when switching jobs or when fresh data arrives.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the buffer resets when the job changes, not when its own state does
  useEffect(() => {
    setEdits(new Map());
  }, [jobId]);

  // Outer scroll viewport. Holds the analysis block + the (possibly windowed)
  // cue list, so existing scroll behavior (analysis scrolls with the list) is
  // preserved. When the list is windowed it is also the virtualizer's scroller.
  // It is positioned so it, not the fixed overlay, is the list's offsetParent.
  const listRef = useRef<HTMLDivElement>(null);
  const completionSnapshot = useRef<{ jobId: number; indexes: Set<number> } | null>(null);
  useEffect(() => {
    const previous = completionSnapshot.current;
    completionSnapshot.current =
      isActive && previewLines
        ? { jobId, indexes: new Set(previewLines.filter((line) => line.completed).map((line) => line.index)) }
        : null;
    if (!previous || previous.jobId !== jobId || !previewLines || (readOnly && !isActive)) return;

    // Apply feedback only to rows mounted when the snapshot arrives. A row
    // revealed later by scrolling or filtering must not replay an old update.
    const rows: HTMLElement[] = [];
    for (const { index, completed } of previewLines) {
      if ((isActive && !completed) || previous.indexes.has(index)) continue;
      const row = listRef.current?.querySelector<HTMLElement>(`#preview-line-${index}`);
      if (row) {
        row.classList.add("preview-cue-completed");
        rows.push(row);
      }
    }
    if (!rows.length) return;
    const clear = () => {
      for (const row of rows) row.classList.remove("preview-cue-completed");
    };
    const timeout = setTimeout(clear, 900);
    return () => {
      clearTimeout(timeout);
      clear();
    };
  }, [jobId, previewLines, isActive, readOnly]);
  // Marks where the cue list begins inside the scroll viewport so the
  // virtualizer can offset for the analysis block rendered above it.
  const listStartRef = useRef<HTMLDivElement>(null);
  // The offset changes whenever the analysis expands, collapses, or rewraps,
  // and a ref read during render sees the previous layout. Measuring after
  // every commit re-renders before paint only when the offset moved.
  const [listOffset, setListOffset] = useState(0);
  useLayoutEffect(() => {
    const offset = listStartRef.current?.offsetTop ?? 0;
    setListOffset((prev) => (prev === offset ? prev : offset));
  });

  useEffect(() => {
    const onSelectionChange = () => setSelection(readCueSelection(listRef.current));
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, []);

  const getValue = useCallback((index: number): string | undefined => edits.get(index), [edits]);
  const isDirty = useCallback(
    (index: number): boolean => {
      if (!edits.has(index)) return false;
      return (edits.get(index) ?? "") !== (baseline.get(index) ?? "");
    },
    [edits, baseline],
  );
  const onChange = useCallback((index: number, value: string) => {
    setEdits((prev) => {
      const next = new Map(prev);
      next.set(index, value);
      return next;
    });
  }, []);

  const dropEdits = useCallback((indexes: readonly number[]) => {
    setEdits((prev) => {
      const next = new Map(prev);
      for (const index of indexes) next.delete(index);
      return next;
    });
  }, []);
  const review = useReviewActions(jobId, dropEdits);
  // Every flag keeps a note on its line, a dismissed one muted with its Undo.
  const reviewNotes = useMemo(
    () => new Map((previewData?.review?.flags ?? []).map((flag) => [flag.index, flag])),
    [previewData?.review],
  );
  // A flag dismissed before this preview opened counts toward nothing; one dismissed in it stays listed.
  const reviewFlags = useMemo(
    () =>
      new Map(
        (previewData?.review?.flags ?? [])
          .filter((flag) => !flag.dismissed || review.dismissedNow.has(flag.index))
          .map((flag) => [flag.index, flag]),
      ),
    [previewData?.review, review.dismissedNow],
  );
  const offered = [...reviewFlags.values()].filter((flag) =>
    offersSuggestion(flag, baseline.get(flag.index) ?? ""),
  ).length;
  const flaggedLines = useMemo(
    () => flaggedLineIndexes(previewData?.lines ?? [], reviewFlags),
    [previewData?.lines, reviewFlags],
  );

  const editCtx: EditCtx = useMemo(
    () => ({
      readOnly,
      getValue,
      isDirty,
      onChange,
      placeholder: t("dashboard.preview.editPlaceholder"),
      editedLabel: t("dashboard.preview.edited"),
      reviewFlag: (index: number) => reviewNotes.get(index),
      applyState: review.stateOf,
      applySuggestion: (flag: JobReviewFlag) => void review.apply(flag),
      dismissFlag: (flag: JobReviewFlag, dismissed: boolean) => void review.setDismissed(flag, dismissed),
    }),
    [readOnly, getValue, isDirty, onChange, t, reviewNotes, review.stateOf, review.apply, review.setDismissed],
  );

  // The effective translated text for a line: edited value if present, else
  // the server baseline. Drives text filters and Copy TSV so they
  // always reflect what the user currently sees.
  const effectiveTranslated = useCallback(
    (line: PreviewLine): string => {
      if (readOnly) return line.translated;
      const edited = edits.get(line.index);
      return edited !== undefined ? edited : line.translated;
    },
    [edits, readOnly],
  );

  // Count of cues whose edited value differs from the saved baseline.
  const dirtyCount = useMemo(() => {
    let n = 0;
    for (const [index, value] of edits) {
      if ((value ?? "") !== (baseline.get(index) ?? "")) n++;
    }
    return n;
  }, [edits, baseline]);

  const filteredLines = useMemo(() => {
    let lines = filterLines(previewData?.lines || [], previewSearch, effectiveTranslated);
    if (isActive && showOnlyTranslated) lines = lines.filter((line) => line.completed);
    if (!readOnly && showOnlyChanged) lines = lines.filter((l) => l.original.trim() !== effectiveTranslated(l).trim());
    if (!readOnly && showOnlyFlagged) lines = lines.filter((l) => flaggedLines.has(l.index));
    return lines;
  }, [
    previewData?.lines,
    previewSearch,
    isActive,
    showOnlyTranslated,
    readOnly,
    showOnlyChanged,
    showOnlyFlagged,
    flaggedLines,
    effectiveTranslated,
  ]);

  const shouldVirtualize = filteredLines.length > VIRTUALIZE_THRESHOLD;

  // Single virtualizer instance, scoped to the outer viewport. Created
  // unconditionally (hooks rules) but only consumed on the windowed path.
  const virtualizer = useVirtualizer({
    count: filteredLines.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => (isMobile ? MOBILE_ROW_ESTIMATE : DESKTOP_ROW_ESTIMATE),
    overscan: 12,
    scrollMargin: listOffset,
  });

  const handleCopy = async (text: string, successMessage: string) => {
    const result = await copyText(text);
    if (result.ok) {
      addToast(successMessage, "success");
      return;
    }
    addToast(t("dashboard.preview.copyFailed"), "error");
  };

  const handleSave = async () => {
    // Only send cues that actually differ from the saved baseline.
    const payload: { index: number; text: string }[] = [];
    for (const [index, value] of edits) {
      if ((value ?? "") !== (baseline.get(index) ?? "")) payload.push({ index, text: value });
    }
    if (payload.length === 0) return;
    setIsSaving(true);
    try {
      const res = await saveJobCues(jobId, payload);
      addToast(t("dashboard.preview.saved", { count: res.updated }), "success");
      // Read the saved lines back first: dropping an edit before that shows its old text.
      await previewQuery.refetch();
      setEdits((prev) => {
        const next = new Map(prev);
        // A line typed in again during the save is not the one that was sent.
        for (const { index, text } of payload) if (next.get(index) === text) next.delete(index);
        return next;
      });
    } catch (error) {
      addToast(saveErrorMessage(t, error), "error");
    } finally {
      setIsSaving(false);
    }
  };

  const handleBilingualDownload = async () => {
    setIsDownloading(true);
    try {
      const { blob, name } = await getBilingualJobDownload(jobId);
      triggerDownload(blob, name);
    } catch (error) {
      const key = error instanceof ApiError && error.status === 409 ? "bilingualMismatch" : "bilingualFailed";
      addToast(t(`subtitleQuality.${key}`), "error");
    } finally {
      setIsDownloading(false);
    }
  };

  const close = async () => {
    if (dirtyCount > 0) {
      const discard = await confirm({
        title: t("dashboard.preview.discardTitle"),
        message: t("dashboard.preview.discardMessage"),
        confirmLabel: t("dashboard.preview.discardConfirm"),
        cancelLabel: t("dashboard.preview.keepEditing"),
        danger: true,
      });
      if (!discard) return;
    }
    onClose();
  };

  const title = previewData?.srtPath?.split("/").pop() || t("dashboard.action.preview");
  const translatedFilter = isActive && (
    <button
      type="button"
      aria-pressed={showOnlyTranslated}
      onClick={() => setShowOnlyTranslated((value) => !value)}
      className={`min-h-touch rounded-md border px-3 py-2 text-xs font-medium ${showOnlyTranslated ? "border-accent bg-accent-soft text-accent" : "border-border bg-surface text-muted hover:text-text"}`}
    >
      {t("dashboard.preview.translatedOnly")}
    </button>
  );

  return (
    <ModalShell
      labelledBy={titleId}
      onClose={() => void close()}
      overlayClassName="fixed inset-0 z-50 bg-scrim p-0 md:p-4"
      panelClassName={`mx-auto flex h-full w-full flex-col overflow-hidden border border-border bg-surface ${isMobile ? "rounded-none" : "max-w-6xl rounded-md md:max-h-[90vh]"}`}
    >
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex flex-wrap items-center justify-between gap-x-1 gap-y-1 border-b border-border px-4 py-3 md:flex-nowrap md:gap-x-4 md:px-6 md:py-4">
          <div className="contents md:block md:min-w-0 md:flex-1">
            <div className="min-w-0 flex-1">
              <h3 id={titleId} className="break-words text-base font-semibold text-text [overflow-wrap:anywhere]">
                {title}
              </h3>
              {previewData && <TranslatedTitle jobId={jobId} saved={previewData.translatedTitle} />}
            </div>
            {previewData && (
              <div className="order-1 flex basis-full flex-wrap items-baseline gap-x-3 text-xs text-faint md:order-none">
                {previewData.targetLang && (
                  <span>
                    → {previewData.targetLang}
                    {!readOnly && ` • ${filteredLines.length}`}
                  </span>
                )}
                {isActive ? (
                  <TranslationProgress preview={previewData} />
                ) : (
                  readOnly && <span>{t(`dashboard.status.${previewData.status}`)}</span>
                )}
              </div>
            )}
          </div>
          {!isMobile && translatedFilter}
          {isMobile && (
            <IconButton
              ref={searchToggleRef}
              icon="search"
              label={t(showSearch ? "dashboard.preview.closeSearch" : "dashboard.preview.search")}
              expanded={showSearch}
              controls={searchId}
              className={showSearch ? "bg-accent-soft text-accent" : ""}
              onClick={() => (showSearch ? closeSearch() : setMobileSearchOpen(true))}
            />
          )}
          <div
            id={searchId}
            className={
              showSearch ? "order-last mt-2 flex w-full items-center gap-1 md:order-none md:mt-0 md:w-56" : "hidden"
            }
          >
            {showSearch && (
              <>
                <input
                  ref={searchRef}
                  type="search"
                  value={previewSearch}
                  onChange={(e) => {
                    if (isMobile) setMobileSearchOpen(true);
                    setPreviewSearch(e.target.value);
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Escape" || (!isMobile && !previewSearch)) return;
                    event.preventDefault();
                    event.stopPropagation();
                    if (isMobile) closeSearch();
                    else setPreviewSearch("");
                  }}
                  placeholder={t("dashboard.preview.search")}
                  aria-label={t("dashboard.preview.search")}
                  className="min-h-touch min-w-0 flex-1 rounded-md border border-border bg-surface-raised px-3 py-2 text-base text-text focus:border-accent md:text-xs [&::-webkit-search-cancel-button]:hidden"
                />
                {previewSearch && (
                  <IconButton
                    icon="close"
                    label={t("dashboard.preview.clearSearch")}
                    onClick={() => {
                      if (isMobile) setMobileSearchOpen(true);
                      setPreviewSearch("");
                      searchRef.current?.focus();
                    }}
                  />
                )}
              </>
            )}
          </div>
          <IconButton icon="close" label={t("common.close")} onClick={() => void close()} />
        </div>
        {isActive && (
          <progress
            className="meter preview-meter block w-full shrink-0"
            max={previewData.totalLines || 1}
            value={previewData.completedLines}
            aria-label={t(`dashboard.preview.stage.${previewData.stage ?? "translating"}`)}
          />
        )}
        {!readOnly && (
          <div className="border-b border-border px-4 py-2">
            <div className="flex flex-wrap gap-2 text-xs">
              <button
                type="button"
                aria-pressed={showOnlyChanged}
                onClick={() => setShowOnlyChanged((v) => !v)}
                className={`rounded-sm px-2 py-1 ${showOnlyChanged ? "bg-accent text-accent-text" : "bg-surface-raised text-muted"}`}
              >
                {t("dashboard.preview.showOnlyChanged")}
              </button>
              {(flaggedLines.size > 0 || showOnlyFlagged) && (
                <button
                  type="button"
                  aria-pressed={showOnlyFlagged}
                  onClick={() => setShowOnlyFlagged((v) => !v)}
                  className={`rounded-sm px-2 py-1 ${showOnlyFlagged ? "bg-accent text-accent-text" : "bg-surface-raised text-muted"}`}
                >
                  {t("dashboard.preview.showOnlyFlagged", { count: flaggedLines.size })}
                </button>
              )}
              <button
                type="button"
                // Keep the selection: a mousedown on the button would otherwise clear it first.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setFix(selection ?? { text: "", column: "original" })}
                className={`rounded-sm px-2 py-1 ${selection ? "bg-accent-soft text-accent" : "bg-surface-raised text-muted"}`}
              >
                {selection
                  ? t("corrections.fix.fixSelection", { text: truncateSelection(selection.text) })
                  : t("corrections.fix.fixAWord")}
              </button>
              <ApplyAllSuggestions offered={offered} file={title} applyAll={review.applyAll} />
            </div>
          </div>
        )}
        <div ref={listRef} className="relative flex-1 overflow-y-auto">
          {previewQuery.isLoading && <PageLoading label={t("dashboard.preview.loading")} />}
          {previewQuery.isError && !previewQuery.isLoading && <PageError onRetry={() => void previewQuery.refetch()} />}
          {previewData?.analysis && <PreviewAnalysis analysis={previewData.analysis} onCopy={handleCopy} />}
          {previewData && filteredLines.length === 0 && !previewQuery.isLoading && (
            <div className="py-12 text-center text-sm text-faint">
              {t(
                isActive && !previewSearch && !previewData.completedLines
                  ? "dashboard.preview.waitingForLines"
                  : "dashboard.preview.noLines",
              )}
            </div>
          )}
          {previewData && filteredLines.length > 0 && (
            <div ref={listStartRef}>
              {shouldVirtualize ? (
                isMobile ? (
                  <PreviewMobileVirtual lines={filteredLines} virtualizer={virtualizer} editCtx={editCtx} />
                ) : (
                  <PreviewDesktopVirtual lines={filteredLines} virtualizer={virtualizer} editCtx={editCtx} />
                )
              ) : isMobile ? (
                <PreviewMobileList lines={filteredLines} editCtx={editCtx} />
              ) : (
                <PreviewDesktopTable lines={filteredLines} editCtx={editCtx} />
              )}
            </div>
          )}
        </div>
        {previewData && (filteredLines.length > 0 || (isMobile && isActive)) && (
          <div className="border-t border-border px-4 py-2 md:px-6 md:py-3 flex flex-wrap items-center justify-end gap-2">
            {isMobile && isActive && <div className="mr-auto">{translatedFilter}</div>}
            {filteredLines.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  const tsv = filteredLines
                    .map((l) => `${l.index}\t${l.original}\t${effectiveTranslated(l)}`)
                    .join("\n");
                  void handleCopy(tsv, t("dashboard.toast.copiedTSV"));
                }}
                className="min-h-touch md:min-h-0 rounded-md border border-border px-3 py-2 text-xs text-muted hover:text-text"
              >
                {t("dashboard.preview.copyTSV")}
              </button>
            )}
            {!readOnly && (
              <>
                <a
                  href={jobDownloadUrl(jobId)}
                  download
                  className="rounded-md border border-border px-3 py-2 text-xs text-muted hover:text-text"
                >
                  {t("dashboard.preview.download")}
                </a>
                {previewData.canDownloadBilingual && (
                  <button
                    type="button"
                    onClick={() => void handleBilingualDownload()}
                    disabled={isDownloading}
                    className="rounded-md border border-border px-3 py-2 text-xs text-muted hover:text-text disabled:opacity-60"
                  >
                    {t(isDownloading ? "subtitleQuality.downloading" : "subtitleQuality.bilingual")}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleSave()}
                  disabled={dirtyCount === 0 || isSaving}
                  className={`rounded-md px-3 py-2 text-xs font-medium ${
                    dirtyCount === 0 || isSaving
                      ? "cursor-not-allowed bg-surface-raised text-faint"
                      : "bg-accent text-accent-text hover:brightness-110"
                  }`}
                >
                  {isSaving
                    ? t("dashboard.preview.saving")
                    : dirtyCount > 0
                      ? t("dashboard.preview.saveChangesCount", { count: dirtyCount })
                      : t("dashboard.preview.saveChanges")}
                </button>
              </>
            )}
          </div>
        )}
      </div>
      {fix && previewData && !readOnly && (
        <FixDialog
          find={fix.text}
          column={fix.column}
          srtPath={previewData.srtPath}
          outputPath={previewData.outputPath}
          targetLang={previewData.targetLang}
          onClose={() => setFix(null)}
        />
      )}
    </ModalShell>
  );
}

function TranslationProgress({ preview }: { preview: JobPreview }) {
  const { t, i18n } = useTranslation();
  const { completedLines: completed = 0, totalLines: total, resumedLines = 0, stage = "translating" } = preview;
  const eta =
    stage === "translating"
      ? estimateJobEta({
          completed: completed - resumedLines,
          total: total - resumedLines,
          elapsedMs: preview.translationElapsedMs ?? 0,
        })
      : null;
  return (
    <>
      <output className="font-medium tabular-nums text-accent">
        {t("dashboard.preview.progress", {
          count: total,
          stage: t(`dashboard.preview.stage.${stage}`),
          completed: completed.toLocaleString(i18n.language),
          total: total.toLocaleString(i18n.language),
          percent: (total ? completed / total : 0).toLocaleString(i18n.language, { style: "percent" }),
        })}
      </output>
      {eta && <span className="tabular-nums">{t("dashboard.etaLeft", { time: formatEta(eta.remainingMs) })}</span>}
    </>
  );
}

/** Text selected inside one cue cell, and which column it came from. */
interface CueSelection {
  text: string;
  column: "original" | "translated";
}

const MAX_SELECTION = 100;

/**
 * The current selection, when it lies in one cue cell of the list: a range in
 * a source cell, or a range inside a translation's editor (a textarea, whose
 * selection the document does not report). Null for anything else, and for
 * selections spanning lines or longer than a term would be.
 */
function readCueSelection(list: HTMLElement | null): CueSelection | null {
  if (!list) return null;
  const active = document.activeElement;
  let text = "";
  let column: CueSelection["column"] | null = null;
  if (active instanceof HTMLTextAreaElement && list.contains(active) && active.dataset.cueCol === "translated") {
    text = active.value.slice(active.selectionStart, active.selectionEnd);
    column = "translated";
  } else {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || !selection.anchorNode) return null;
    const anchor = selection.anchorNode instanceof Element ? selection.anchorNode : selection.anchorNode.parentElement;
    const cell = anchor?.closest<HTMLElement>("[data-cue-col]");
    if (!cell || !list.contains(cell) || !selection.focusNode || !cell.contains(selection.focusNode)) return null;
    text = selection.toString();
    column = cell.dataset.cueCol === "translated" ? "translated" : "original";
  }
  text = text.trim();
  if (!column || !text || /[\r\n]/.test(text) || text.length > MAX_SELECTION) return null;
  return { text, column };
}

function truncateSelection(text: string): string {
  return text.length > 24 ? `${text.slice(0, 23)}…` : text;
}

function filterLines(lines: PreviewLine[], search: string, effective: (line: PreviewLine) => string): PreviewLine[] {
  if (!search) return lines;
  const q = search.toLowerCase();
  return lines.filter((l) => l.original.toLowerCase().includes(q) || effective(l).toLowerCase().includes(q));
}

// Auto-growing translated-text editor bound to the shared edit context, keyed
// by the stable cue index. Works identically in the table, list, and windowed
// paths because state lives in the parent, not in row position.
function TranslatedEditor({ line, editCtx }: { line: PreviewLine; editCtx: EditCtx }) {
  const edited = editCtx.getValue(line.index);
  const value = edited !== undefined ? edited : line.translated;
  const dirty = editCtx.isDirty(line.index);
  const flagsId = useId();
  const reviewId = useId();
  if (editCtx.readOnly) return <div className="whitespace-pre-wrap break-words text-text">{line.translated}</div>;
  const reviewFlag = editCtx.reviewFlag(line.index);
  const describedBy = [line.flags?.length ? flagsId : "", reviewFlag ? reviewId : ""].join(" ").trim();
  return (
    <>
      <textarea
        data-cue-col="translated"
        value={value}
        onChange={(e) => editCtx.onChange(line.index, e.target.value)}
        placeholder={editCtx.placeholder}
        rows={1}
        aria-label={editCtx.placeholder}
        aria-describedby={describedBy || undefined}
        className={`w-full resize-y rounded-sm border bg-surface px-2 py-1 text-xs text-text focus:border-accent ${
          dirty ? "border-accent-line bg-accent-soft" : "border-transparent hover:border-border"
        }`}
        style={{ minHeight: "1.75rem", fieldSizing: "content" } as React.CSSProperties}
      />
      <QualityFlagChips id={flagsId} flags={line.flags} />
      {reviewFlag && (
        <ReviewFlagNote
          descriptionId={reviewId}
          flag={reviewFlag}
          current={line.translated}
          state={editCtx.applyState(line.index)}
          onApply={editCtx.applySuggestion}
          onDismiss={editCtx.dismissFlag}
        />
      )}
    </>
  );
}

function PreviewDesktopTable({ lines, editCtx }: { lines: PreviewLine[]; editCtx: EditCtx }) {
  const { t } = useTranslation();
  return (
    <table className="w-full text-sm">
      <thead className="sticky top-0 bg-surface text-faint text-xs uppercase">
        <tr>
          <th className="px-3 py-2 text-left w-8">{t("dashboard.preview.colIndex")}</th>
          <th className="px-3 py-2 text-left w-24">{t("dashboard.preview.colTime")}</th>
          <th className="px-3 py-2 text-left">{t("dashboard.preview.colOriginal")}</th>
          <th className="px-3 py-2 text-left">{t("dashboard.preview.colTranslated")}</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-border-subtle">
        {lines.map((line) => (
          <PreviewLineRow key={line.index} line={line} table editCtx={editCtx} />
        ))}
      </tbody>
    </table>
  );
}

function PreviewMobileList({ lines, editCtx }: { lines: PreviewLine[]; editCtx: EditCtx }) {
  return (
    <div className="space-y-3 p-4">
      {lines.map((line) => (
        <PreviewLineRow key={line.index} line={line} editCtx={editCtx} />
      ))}
    </div>
  );
}

type Virtualizer = ReturnType<typeof useVirtualizer<HTMLDivElement, Element>>;

// Windowed desktop body. Uses a CSS-grid header + absolutely-positioned grid
// rows (mirroring JobsTableDesktop) because <tr>/<table> can't be absolutely
// positioned inside the virtualizer spacer. Column widths come from
// DESKTOP_GRID_COLS so the header and rows stay aligned.
function PreviewDesktopVirtual({
  lines,
  virtualizer,
  editCtx,
}: {
  lines: PreviewLine[];
  virtualizer: Virtualizer;
  editCtx: EditCtx;
}) {
  const { t } = useTranslation();
  const TH = "px-3 py-2 text-left";
  return (
    <div className="text-sm">
      <div
        className="sticky top-0 z-10 grid bg-surface text-faint text-xs uppercase"
        style={{ gridTemplateColumns: DESKTOP_GRID_COLS }}
      >
        <div className={TH}>{t("dashboard.preview.colIndex")}</div>
        <div className={TH}>{t("dashboard.preview.colTime")}</div>
        <div className={TH}>{t("dashboard.preview.colOriginal")}</div>
        <div className={TH}>{t("dashboard.preview.colTranslated")}</div>
        <div className={TH}></div>
      </div>
      <div style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}>
        {virtualizer.getVirtualItems().map((vitem) => {
          const line = lines[vitem.index];
          return (
            <PreviewLineGridRow
              key={line.index}
              line={line}
              dataIndex={vitem.index}
              measureRef={virtualizer.measureElement}
              start={vitem.start - virtualizer.options.scrollMargin}
              editCtx={editCtx}
            />
          );
        })}
      </div>
    </div>
  );
}

// Windowed mobile body. Same card markup as PreviewMobileList, absolutely
// positioned inside the virtualizer spacer.
function PreviewMobileVirtual({
  lines,
  virtualizer,
  editCtx,
}: {
  lines: PreviewLine[];
  virtualizer: Virtualizer;
  editCtx: EditCtx;
}) {
  return (
    <div className="p-4">
      <div style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}>
        {virtualizer.getVirtualItems().map((vitem) => {
          const line = lines[vitem.index];
          return (
            <div
              key={line.index}
              data-index={vitem.index}
              ref={virtualizer.measureElement}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                paddingBottom: 12,
                transform: `translateY(${vitem.start - virtualizer.options.scrollMargin}px)`,
              }}
            >
              <PreviewLineRow line={line} editCtx={editCtx} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function PreviewLineRow({ line, table = false, editCtx }: { line: PreviewLine; table?: boolean; editCtx: EditCtx }) {
  const { t } = useTranslation();

  if (table) {
    return (
      <tr id={`preview-line-${line.index}`}>
        <td className="px-3 py-2 text-faint text-xs align-top">{line.index}</td>
        <td className="px-3 py-2 text-xs text-faint font-mono align-top whitespace-nowrap">
          {formatTimecode(line.start)}
        </td>
        <td data-cue-col="original" className="px-3 py-2 text-muted align-top text-xs">
          {line.original}
        </td>
        <td className="px-3 py-2 align-top text-xs">
          <TranslatedEditor line={line} editCtx={editCtx} />
        </td>
      </tr>
    );
  }

  return (
    <div id={`preview-line-${line.index}`} className="rounded-md border border-border bg-surface-raised p-3">
      <div className="mb-2 flex items-center justify-between text-xs text-faint">
        <span>#{line.index}</span>
        <span className="font-mono">{formatTimecode(line.start)}</span>
      </div>
      <div className="space-y-2 text-xs">
        <div>
          <div className="mb-1 text-xs uppercase text-faint">{t("dashboard.preview.colOriginal")}</div>
          <div data-cue-col="original" className="text-muted">
            {line.original}
          </div>
        </div>
        <div>
          <div className="mb-1 text-xs uppercase text-faint">{t("dashboard.preview.colTranslated")}</div>
          <TranslatedEditor line={line} editCtx={editCtx} />
        </div>
      </div>
    </div>
  );
}

// Grid-layout equivalent of the desktop table row, used only on the windowed
// path. Same id, same cell content
// as the <tr> variant, but laid out via DESKTOP_GRID_COLS and absolutely
// positioned inside the virtualizer spacer.
function PreviewLineGridRow({
  line,
  dataIndex,
  measureRef,
  start,
  editCtx,
}: {
  line: PreviewLine;
  dataIndex: number;
  measureRef: (el: HTMLElement | null) => void;
  start: number;
  editCtx: EditCtx;
}) {
  return (
    <div
      id={`preview-line-${line.index}`}
      data-index={dataIndex}
      ref={measureRef}
      className="grid border-b border-border-subtle"
      style={{
        gridTemplateColumns: DESKTOP_GRID_COLS,
        position: "absolute",
        top: 0,
        left: 0,
        width: "100%",
        transform: `translateY(${start}px)`,
      }}
    >
      <div className="px-3 py-2 text-faint text-xs">{line.index}</div>
      <div className="px-3 py-2 text-xs text-faint font-mono whitespace-nowrap">{formatTimecode(line.start)}</div>
      <div data-cue-col="original" className="px-3 py-2 text-muted text-xs">
        {line.original}
      </div>
      <div className="px-3 py-2 text-xs">
        <TranslatedEditor line={line} editCtx={editCtx} />
      </div>
    </div>
  );
}
