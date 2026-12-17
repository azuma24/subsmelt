import { useState } from "react";
import { Link } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import * as api from "../../api";
import { type TFunction, useTranslation } from "../../i18n";
import { getErrorMessage } from "../../lib";
import type { YoutubeFailureCause, YoutubeRetryAllResult, YoutubeVideo } from "../../types";
import { ActionButton } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";
import { relativeFromNow } from "./format";

type SettingsSection = "stt" | "youtube" | "llm";

/** The Settings section where the next step of a cause is taken; none for a cause fixed elsewhere. */
const CAUSE_SETTINGS: Partial<Record<YoutubeFailureCause, SettingsSection>> = {
  backend_unreachable: "stt",
  backend_lost: "stt",
  transcription_failed: "stt",
  download_restricted: "youtube",
  download_rate_limited: "youtube",
  download_folder: "youtube",
  download_failed: "youtube",
  translation_failed: "llm",
};

/** A video with a failure to explain: a failed one, or one that tries again on its own after its last failure. */
export type ExplainedVideo = YoutubeVideo & { failure: YoutubeFailureCause };

/** Whether the row explains a failure in place of its plain reason. A video running again has nothing to explain yet. */
export const explainsFailure = (video: YoutubeVideo): video is ExplainedVideo =>
  video.failure !== null && (video.status === "failed" || video.pct === undefined);

function causeTitle(video: ExplainedVideo, t: TFunction): string {
  if (video.failure === "unknown" && video.attempts > 0)
    return t("youtube.failure.unknownAfter", { count: video.attempts });
  return t(`youtube.failure.cause.${video.failure}.title`);
}

/** Whether SubSmelt goes on by itself: stopped for good on a failed video, or when it tries next. */
function whatHappensNext(video: ExplainedVideo, t: TFunction, lang: string): string {
  if (video.status !== "failed")
    return video.retry_after && Date.parse(video.retry_after) > Date.now()
      ? t("youtube.failure.retrying", { time: relativeFromNow(video.retry_after, lang) })
      : t("youtube.failure.retryingSoon");
  // An unknown cause names the attempts in its title already.
  return video.attempts > 0 && video.failure !== "unknown"
    ? t("youtube.failure.stoppedAfter", { count: video.attempts })
    : t("youtube.failure.stopped");
}

interface FailureNoteProps {
  video: ExplainedVideo;
  /** The visible Retry of a failed video. */
  onRetry: () => void;
  /** The row title's id, so Retry is described by the video it retries. */
  titleId: string;
}

/**
 * What went wrong in plain words, what to do about it, and whether SubSmelt
 * tries again by itself. The system's own message stays below, smaller and
 * selectable, for a bug report or a search.
 */
export function FailureNote({ video, onRetry, titleId }: FailureNoteProps) {
  const { t, i18n } = useTranslation();
  const failed = video.status === "failed";
  const section = failed ? CAUSE_SETTINGS[video.failure] : undefined;
  return (
    <div className="mt-2 space-y-1">
      <p className={`text-sm font-medium leading-5 ${failed ? "text-danger" : "text-warning"}`}>
        {causeTitle(video, t)}
      </p>
      <p className="text-xs leading-5 text-muted">
        {failed && <>{t(`youtube.failure.cause.${video.failure}.next`)} </>}
        {whatHappensNext(video, t, i18n.language)}
      </p>
      {video.reason && (
        <p className="select-text font-mono text-xs leading-5 text-faint [overflow-wrap:anywhere]">{video.reason}</p>
      )}
      {failed && (
        <div className="flex flex-wrap items-center gap-x-4">
          <ActionButton variant="ghost" size="sm" onClick={onRetry} describedBy={titleId}>
            {t("youtube.actions.retry")}
          </ActionButton>
          {section && (
            <Link
              to={`/settings?section=${section}`}
              className="inline-flex min-h-touch items-center rounded-sm text-xs font-medium text-accent hover:underline"
            >
              {t(`youtube.failure.settings.${section}`)}
            </Link>
          )}
        </div>
      )}
    </div>
  );
}

/** The toast after Retry all: how many were queued, and why any failed video was left as it is. */
export function retryAllMessage(result: YoutubeRetryAllResult, t: TFunction): string {
  return [
    result.queued > 0 ? t("youtube.retryAll.queued", { count: result.queued }) : t("youtube.retryAll.none"),
    result.removed > 0 ? t("youtube.retryAll.removed", { count: result.removed }) : null,
    result.otherPlaylist > 0 ? t("youtube.retryAll.otherPlaylist", { count: result.otherPlaylist }) : null,
  ]
    .filter(Boolean)
    .join(" ");
}

/** Heads the Needs attention tab when more than one video failed: every failed video goes back in one request. */
export function RetryAllBar({ playlistId, count }: { playlistId: string; count: number }) {
  const { t } = useTranslation();
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const retryAll = async () => {
    setBusy(true);
    try {
      const result = await api.retryFailedYoutubeVideos(playlistId);
      const leftAlone = result.removed + result.otherPlaylist;
      addToast(retryAllMessage(result, t), leftAlone > 0 || result.queued === 0 ? "info" : "success");
    } catch (error) {
      addToast(t("youtube.retryAll.failed", { error: getErrorMessage(error) }), "error");
    } finally {
      setBusy(false);
      void queryClient.invalidateQueries({ queryKey: ["youtube"] });
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-border bg-surface-raised px-4 py-2">
      <p className="min-w-0 flex-1 basis-[240px] text-sm leading-5 text-text">
        {t("youtube.retryAll.summary", { count })}
      </p>
      <ActionButton size="sm" onClick={() => void retryAll()} busy={busy}>
        {t("youtube.retryAll.button", { count })}
      </ActionButton>
    </div>
  );
}
