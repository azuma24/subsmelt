import { transcriptionRetryRequest } from "../../../shared/transcription";
import { useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "../../i18n";
import * as api from "../../api";
import { getErrorMessage } from "../../lib";
import { LIBRARY_QUERY_KEY, useTranscriptionWorkQuery } from "../../hooks";
import { useToast } from "../../ui/Toast";
import type { TranscriptionHistoryEntry } from "../../types";
import type { ManualTranscriptionProgress, TranscribePostAction } from "./transcription-progress";

export interface UseManualTranscriptionResult {
  transcriptionProgressByPath: Record<string, ManualTranscriptionProgress>;
  transcribingPath: string | null;
  isTranscribePending: boolean;
  isRetryPending: boolean;
  handleTranscribe: (
    videoPath: string,
    postAction: TranscribePostAction,
    opts?: { skipRescan?: boolean },
  ) => Promise<void>;
  handleCancelTranscription: (videoPath: string) => Promise<void>;
  handleBatchTranscribe: (videoPaths: string[], postAction: TranscribePostAction) => Promise<boolean>;
  handleRetryTranscription: (attempt: TranscriptionHistoryEntry) => Promise<void>;
}

/** Commands and observation only: the server owns every file in a batch. */
export function useManualTranscription(): UseManualTranscriptionResult {
  const { t } = useTranslation();
  const { addToast } = useToast();
  const client = useQueryClient();
  const query = useTranscriptionWorkQuery();
  const items = query.data?.items;
  const active = (items ?? []).filter((item) => item.status === "running" || item.status === "queued");
  const transcriptionProgressByPath = useMemo(() => {
    const progress: Record<string, ManualTranscriptionProgress> = {};
    for (const item of items ?? []) {
      if (item.kind !== "file") continue;
      progress[item.input] = {
        stage:
          item.status === "queued"
            ? "preflighting"
            : item.status === "running"
              ? "transcribing"
              : item.status === "succeeded"
                ? "complete"
                : item.status === "cancelled"
                  ? "cancelled"
                  : "failed",
        pct: item.progress,
        liveSegment: item.status === "running" ? item.liveSegment : undefined,
        postAction:
          item.plan?.effective.post_action ??
          (item.request?.postAction === "transcribe_and_translate" ? "transcribe_and_translate" : "transcribe_only"),
        message: item.error,
      };
    }
    return progress;
  }, [items]);
  const submit = async (paths: string[], request: { postAction: TranscribePostAction }) => {
    try {
      await api.queueTranscriptionWork(paths.map((input) => ({ kind: "file", input, request })));
      void query.refetch();
      return true;
    } catch (error) {
      addToast(t("dashboard.toast.transcriptionFailed", { message: getErrorMessage(error) }), "error");
      return false;
    }
  };
  return {
    transcriptionProgressByPath,
    transcribingPath: active.find((item) => item.status === "running")?.input ?? null,
    isTranscribePending: active.length > 0,
    isRetryPending: false,
    handleTranscribe: async (path, action) => {
      await submit([path], { postAction: action });
    },
    handleBatchTranscribe: (paths, action) => submit(paths, { postAction: action }),
    handleCancelTranscription: async (path) => {
      try {
        await Promise.all(
          active.filter((item) => item.input === path).map((item) => api.cancelTranscriptionWork(item.id)),
        );
        void query.refetch();
      } catch (error) {
        addToast(t("dashboard.toast.cancelFailed", { error: getErrorMessage(error) }), "error");
      }
    },
    handleRetryTranscription: async (attempt) => {
      await submit([attempt.inputPath], transcriptionRetryRequest(attempt));
      void client.invalidateQueries({ queryKey: LIBRARY_QUERY_KEY });
    },
  };
}
