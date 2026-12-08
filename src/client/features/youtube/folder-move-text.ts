import type { TFunction } from "../../i18n";
import type { YoutubeFolderMoveFailure, YoutubeFolderMoveRefusal } from "../../types";

export function refusalText(t: TFunction, refusal: YoutubeFolderMoveRefusal): string {
  const key = `youtube.folderMove.refusal.${refusal.code}`;
  switch (refusal.code) {
    case "invalid_name":
      return t(`youtube.folderMove.refusal.invalidName.${refusal.rule}`);
    case "folder_in_use":
      return t(key, { title: refusal.by.title });
    case "target_exists":
    case "target_has_records":
    case "source_missing":
      return t(key, { path: refusal.path });
    case "move_pending":
      return t(key, { from: refusal.from, to: refusal.to });
    case "busy":
      return t(key, {
        work: refusal.work
          .map((work) => t(`youtube.folderMove.busy.${work.kind}`, { titles: work.titles.join(", ") }))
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
