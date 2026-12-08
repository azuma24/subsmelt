import type { TFunction } from "../../i18n";
import { followDetail } from "../../../shared/youtube-folders";
import type {
  YoutubeBusyWork,
  YoutubeFolderMoveFailure,
  YoutubeFolderMoveRefusal,
  YoutubeFollowRef,
} from "../../types";

/** A follow's title, with its channel or folder beside it when that tells it apart from others of the title. */
function followLabel(t: TFunction, follow: YoutubeFollowRef): string {
  const detail = followDetail(follow);
  return detail ? t("youtube.folderMove.followLabel", { title: follow.title, detail }) : follow.title;
}

export const sharedWithText = (t: TFunction, follows: readonly YoutubeFollowRef[]): string =>
  follows.map((follow) => followLabel(t, follow)).join(", ");

function namedWork(t: TFunction, { titles, count }: YoutubeBusyWork): string {
  const named = titles.join(", ");
  return count > titles.length
    ? t("youtube.folderMove.andMore", { titles: named, more: count - titles.length })
    : named;
}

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
      return t(key, { path: refusal.path });
    case "move_pending":
      return t(key, { title: followLabel(t, refusal.playlist) });
    case "busy":
      return t(key, {
        work: refusal.work
          .map((work) => t(`youtube.folderMove.busy.${work.kind}`, { titles: namedWork(t, work) }))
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
