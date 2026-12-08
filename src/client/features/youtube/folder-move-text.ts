import type { TFunction } from "../../i18n";
import { followDetail } from "../../../shared/youtube-folders";
import type { YoutubeFolderMoveOutcome } from "../../api";
import type {
  YoutubeFinishAsFoundPlan,
  YoutubeFolderMoveFailure,
  YoutubeFolderMoveRefusal,
  YoutubeFolderMoveReport,
  YoutubeFollowRef,
  YoutubeNamedFiles,
} from "../../types";

/** A follow's title, with its channel or folder beside it when that tells it apart from others of the title. */
function followLabel(t: TFunction, follow: YoutubeFollowRef): string {
  const detail = followDetail(follow);
  return detail ? t("youtube.folderMove.followLabel", { title: follow.title, detail }) : follow.title;
}

export const sharedWithText = (t: TFunction, follows: readonly YoutubeFollowRef[]): string =>
  follows.map((follow) => followLabel(t, follow)).join(", ");

/** The names a list carries, and how many more it only counts. */
function namesText(t: TFunction, names: readonly string[], count: number): string {
  const named = names.join(", ");
  return count > names.length ? t("youtube.folderMove.andMore", { titles: named, more: count - names.length }) : named;
}

export const namedFilesText = (t: TFunction, { names, count }: YoutubeNamedFiles): string => namesText(t, names, count);

export function refusalText(t: TFunction, refusal: YoutubeFolderMoveRefusal): string {
  const key = `youtube.folderMove.refusal.${refusal.code}`;
  switch (refusal.code) {
    case "invalid_name":
      return t(`youtube.folderMove.refusal.invalidName.${refusal.rule}`);
    case "folder_in_use":
      return t(key, { title: followLabel(t, refusal.by) });
    case "target_exists":
    case "target_has_records":
    case "source_missing":
    case "backup_in_the_way":
    case "symlink":
      return t(key, { path: refusal.path });
    case "move_pending":
    case "folder_reserved":
      return t(key, { title: followLabel(t, refusal.playlist) });
    case "volume_away":
      return t(`youtube.folderMove.refusal.volumeAway.${refusal.tree}`, { path: refusal.path });
    case "busy":
      return t(key, {
        work: refusal.work
          .map((work) => t(`youtube.folderMove.busy.${work.kind}`, { titles: namesText(t, work.titles, work.count) }))
          .join("; "),
      });
    case "same_folder":
    case "download_root":
      return t(key);
  }
}

export function failureText(t: TFunction, failure: YoutubeFolderMoveFailure): string {
  const values = { path: failure.path, cause: failure.cause };
  return failure.state === "unchanged"
    ? t("youtube.folderMove.failedUnchanged", values)
    : t("youtube.folderMove.failedPending", values);
}

/** Why Finish with what is there cannot run now, or null when it can. */
export function asFoundBlockedText(t: TFunction, plan: YoutubeFinishAsFoundPlan): string | null {
  if (plan.competing.count > 0)
    return t("youtube.folderMove.stopped.choice.asFoundCompeting", {
      count: plan.competing.count,
      files: namedFilesText(t, plan.competing),
    });
  return plan.refusal ? refusalText(t, plan.refusal) : null;
}

/** Why Forget this move cannot run now; null when it can, as the report gives a reason only then. */
export function forgetBlockedText(t: TFunction, forget: YoutubeFolderMoveReport["forget"]): string | null {
  const values = { count: forget.files.count, files: namedFilesText(t, forget.files) };
  switch (forget.reason) {
    case "in_other_folder":
      return t("youtube.folderMove.stopped.choice.forgetElsewhere", values);
    case "not_on_disk":
      return t("youtube.folderMove.stopped.choice.forgetGone", values);
    case "volume_away":
      return t("youtube.folderMove.stopped.choice.forgetVolume");
    case null:
      return null;
  }
}

/** What to tell the person when a request to end a stopped move was refused or failed. */
export function outcomeErrorText(t: TFunction, outcome: Extract<YoutubeFolderMoveOutcome, { ok: false }>): string {
  if (outcome.failure) return failureText(t, outcome.failure);
  if (outcome.refusal) return refusalText(t, outcome.refusal);
  const { report } = outcome;
  if (outcome.code === "move_unresolved" && report) return forgetBlockedText(t, report.forget) ?? outcome.error;
  if (outcome.code === "move_competing" && report?.asFound)
    return asFoundBlockedText(t, report.asFound) ?? outcome.error;
  return outcome.error;
}
