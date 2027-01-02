import { useMemo, useState } from "react";
import { useTranslation } from "../../i18n";
import * as api from "../../api";
import { useMutationWithInvalidation } from "../../hooks";
import type { Job, QueueStartOutcome } from "../../types";
import type { QueuePlace } from "../../../shared/queue-order";
import { useConfirm } from "../../ui/ConfirmModal";
import { useToast } from "../../ui/Toast";
import type { FileRow } from "./file-rows";
import { extractableVideos, picksIn, type Picks, selectionJobs, transcribableVideos } from "./file-selection";
import { useBulkQualityFix } from "./useBulkQualityFix";
import type { UseManualTranscriptionResult } from "./useManualTranscription";

const NONE: ReadonlySet<string> = new Set();

const RUN_TOASTS = {
  started: "library.selection.started",
  joined: "library.selection.addedToRun",
  running: "library.selection.alreadyInRun",
  waiting: "library.selection.startsAfterWait",
} as const satisfies Record<QueueStartOutcome, string>;

interface FileSelectionInput {
  /** Names the list shown (folder, language, status, search): another list starts with nothing picked. */
  view: string;
  shown: readonly FileRow[];
  jobsById: ReadonlyMap<number, Job>;
  queue: ReadonlyMap<number, QueuePlace>;
  transcription: UseManualTranscriptionResult | null;
}

/**
 * The files picked in the list, and Run, Run next, Retry and Remove from
 * queue on every waiting or failed language of them at once, and Fix quality
 * on their finished ones. Each action clears the selection once the server
 * takes it.
 */
export function useFileSelection({ view, shown, jobsById, queue, transcription }: FileSelectionInput) {
  const { t } = useTranslation();
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const [stored, setPicks] = useState<Picks>({ view, keys: NONE });
  const picks = picksIn(stored, view, shown);
  if (picks !== stored) setPicks(picks);
  const { keys } = picks;
  const selection = useMemo(() => selectionJobs(shown, keys, jobsById, queue), [shown, keys, jobsById, queue]);
  const pick = (next: ReadonlySet<string>) => setPicks({ view, keys: next });

  const run = useMutationWithInvalidation((ids: number[]) => api.startQueue(ids));
  const runNext = useMutationWithInvalidation((ids: number[]) => api.runJobsNext(ids));
  const retry = useMutationWithInvalidation((ids: number[]) => api.retryJobsApi(ids));
  const remove = useMutationWithInvalidation((ids: number[]) => api.deleteJobsApi(ids));
  const qualityFix = useBulkQualityFix();
  const [submitting, setSubmitting] = useState(false);
  const videos = transcription ? transcribableVideos(selection.rows, transcription.transcriptionProgressByPath) : [];
  const settle = async (action: () => Promise<string>) => {
    try {
      addToast(await action(), "info");
      pick(NONE);
    } catch (e) {
      addToast(e instanceof Error ? e.message : t("dashboard.toast.actionFailed"), "error");
    }
  };
  const { waiting, failed, fixable } = selection;

  return {
    ...selection,
    isPicked: (key: string) => keys.has(key),
    // From the latest picks, so two quick taps before a render both count.
    toggle: (key: string) =>
      setPicks((current) => {
        const next = new Set(picksIn(current, view, shown).keys);
        if (!next.delete(key)) next.add(key);
        return { view, keys: next };
      }),
    pickAll: () => pick(new Set(shown.map((row) => row.item.key))),
    clear: () => pick(NONE),
    busy:
      submitting || run.isPending || runNext.isPending || retry.isPending || remove.isPending || qualityFix.isPending,
    transcribable: videos.length,
    extractable: extractableVideos(selection.rows),
    transcribe: async () => {
      if (!transcription || !videos.length) return;
      if (videos.length > 500) {
        addToast(t("library.selection.transcriptionLimit"), "error");
        return;
      }
      setSubmitting(true);
      try {
        if (await transcription.handleBatchTranscribe(videos, "transcribe_only")) pick(NONE);
      } finally {
        setSubmitting(false);
      }
    },
    fixQuality: async () => {
      if (await qualityFix.run(fixable)) pick(NONE);
    },
    run: () =>
      settle(async () => {
        const { outcome } = await run.mutateAsync(waiting);
        return t(RUN_TOASTS[outcome], { count: waiting.length });
      }),
    runNext: () =>
      settle(async () => {
        const { moved, ignored } = await runNext.mutateAsync(waiting);
        const stayed = ignored > 0 ? ` ${t("library.selection.movedNextIgnored", { count: ignored })}` : "";
        return `${t("library.selection.movedNext", { count: moved })}${stayed}`;
      }),
    retry: () =>
      settle(async () => {
        const { updated } = await retry.mutateAsync(failed);
        return t("library.selection.retried", { count: updated });
      }),
    remove: async () => {
      const ok = await confirm({
        title: t("library.selection.removeTitle"),
        // The count is the one at the click; the server removes only what still waits when the dialog is confirmed.
        message: `${t("library.selection.removeMessage", { count: waiting.length })} ${t("library.selection.removeStarted")}`,
        confirmLabel: t("library.selection.removeConfirm"),
        danger: true,
      });
      if (!ok) return;
      await settle(async () => {
        const { deleted } = await remove.mutateAsync(waiting);
        return t("library.selection.removed", { count: deleted });
      });
    },
  };
}

export type FileSelection = ReturnType<typeof useFileSelection>;
