import type {
  BusyWork,
  FolderMoveFailure,
  FolderMoveRefusal,
  FolderMoveReport,
  FollowRef,
  NamedFiles,
} from "../../../shared/youtube-folders.js";
import { followDetail } from "../../../shared/youtube-folders.js";
import { FOLDER_NAME_ERRORS } from "../playlists.js";

const BUSY_WORDS: Record<BusyWork["kind"], string> = {
  download: "downloading",
  subtitles: "making subtitles for",
  transcription: "transcribing",
  translation: "translating",
  transcribe_queue: "waiting on the Transcribe page with",
};

function followLabel(follow: FollowRef): string {
  const detail = followDetail(follow);
  return detail ? `${follow.title} (${detail})` : follow.title;
}

const namedWork = ({ titles, count }: BusyWork) =>
  count > titles.length ? `${titles.join(", ")} and ${count - titles.length} more` : titles.join(", ");

export function refusalAnswer(refusal: FolderMoveRefusal): { status: number; error: string } {
  switch (refusal.code) {
    case "invalid_name":
      return { status: 400, error: FOLDER_NAME_ERRORS[refusal.rule] };
    case "same_folder":
      return { status: 400, error: "That is the folder the playlist already uses" };
    case "download_root":
      return { status: 400, error: "The YouTube download folder must be a folder inside the media folder" };
    case "folder_in_use":
      return { status: 409, error: `${followLabel(refusal.by)} already saves into that folder` };
    case "target_exists":
      return { status: 409, error: `${refusal.path} already exists and is not empty` };
    case "target_has_records":
      return { status: 409, error: `SubSmelt still has records of files in ${refusal.path}` };
    case "backup_in_the_way":
      return {
        status: 409,
        error: `A correction backup of an earlier folder of that name, corrections-originals/${refusal.path}, would be replaced`,
      };
    case "source_missing":
      return { status: 409, error: `${refusal.path} is not on disk; is its volume mounted?` };
    case "move_pending":
      return {
        status: 409,
        error: `A folder move of ${followLabel(refusal.playlist)} did not finish; choose Finish move on that playlist first`,
      };
    case "folder_reserved":
      return { status: 409, error: reservedAnswer(refusal.playlist) };
    case "symlink":
      return {
        status: 409,
        error: `${refusal.path} is a link, or is reached through one. SubSmelt does not move files through links; replace it with the real folder or file first.`,
      };
    case "volume_away":
      return {
        status: 409,
        error: `The ${refusal.tree === "media" ? "download" : "notes"} folder ${refusal.path} is missing or empty; is its volume mounted? Nothing was changed.`,
      };
    case "busy": {
      const running = refusal.work.map((work) => `${BUSY_WORDS[work.kind]} ${namedWork(work)}`).join("; ");
      return { status: 409, error: `The folder cannot move while SubSmelt is ${running}. Try again when it finishes.` };
    }
  }
}

export function failureAnswer(failure: FolderMoveFailure): string {
  const state =
    failure.state === "unchanged"
      ? "Every file is back where it was."
      : "No record was changed. Its playlist shows where the files are and what to do next.";
  return `Moving the folder stopped at ${failure.path}: ${failure.cause}. ${state}`;
}

export const reservedAnswer = (playlist: FollowRef): string =>
  `A folder move of ${followLabel(playlist)} that did not finish uses that folder. Finish that move first, or choose another folder.`;

const namedFiles = ({ count, names }: NamedFiles): string =>
  count > names.length ? `${names.join(", ")} and ${count - names.length} more` : names.join(", ");

const FORGET_REASONS: Record<NonNullable<FolderMoveReport["forget"]["reason"]>, (files: NamedFiles) => string> = {
  in_other_folder: (files) =>
    `${files.count} of the move's files ${files.count === 1 ? "is" : "are"} in the folder the records do not name: ${namedFiles(files)}. Choose Finish move or Finish with what is there instead, or move them back by hand.`,
  not_on_disk: (files) =>
    `The records name files that are not on disk: ${namedFiles(files)}. Put them back there, then try again.`,
  volume_away: () => "The download or notes folder is missing or empty; is its volume mounted? Nothing was changed.",
};

export function forgetAnswer(report: FolderMoveReport): string {
  const { reason, files } = report.forget;
  return reason ? FORGET_REASONS[reason](files) : "This move cannot be forgotten now.";
}

export const competingAnswer = (report: FolderMoveReport): string =>
  `Two different files hold one name between the old and the new folder: ${namedFiles(report.asFound!.competing)}. Move or rename one of each pair by hand, then try again. Nothing was changed.`;

export const AS_FOUND_CHANGED =
  "The files on disk are not as this list showed them. Look at the new list, then confirm again.";
