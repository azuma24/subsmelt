import type {
  BusyWork,
  FolderMoveCause,
  FolderMoveFailure,
  FolderMoveRecordFault,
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
    case "spelled_otherwise":
      return {
        status: 409,
        error: `The folder ${refusal.path} is already on disk, spelled differently from the folder this move would make. Rename one of them so the two are spelled the same.`,
      };
    case "unreadable":
      return {
        status: 409,
        error: `${refusal.path} cannot be read, so SubSmelt does not know what is in it. Check its permissions and that its volume is mounted. Nothing was changed. The system's message: ${refusal.system}`,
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

const andMore = (more: number) => (more > 0 ? ` (and ${more} more)` : "");

export function causeAnswer(cause: FolderMoveCause): string {
  switch (cause.code) {
    case "missing":
      return `is missing from both folders${andMore(cause.more)}`;
    case "changed":
      return `is not the file the move listed${andMore(cause.more)}`;
    case "both":
      return `is in both folders${andMore(cause.more)}`;
    case "blocked":
      return `is kept out by something at the path it would move to${andMore(cause.more)}`;
    case "shadowed":
      return `is in the new folder, and another file has taken its old name${andMore(cause.more)}`;
    case "conflict":
      return `is replaced by other files in both folders${andMore(cause.more)}`;
    case "not_at_new":
      return "has files that are not at their new path";
    case "path_taken":
      return "something is already at the path it would move to";
    case "not_one_file":
      return "is no longer one file under both names";
    case "link":
      return "is a link, or is reached through one, and SubSmelt does not move files through links";
    case "unreadable":
      return `cannot be read, so SubSmelt does not know what is in it (the system's message: ${cause.system})`;
    case "records":
      return `the stored paths could not be rewritten (the system's message: ${cause.system})`;
    case "unsaved":
      return `the files moved and the stored paths follow them, but the correction rules' folders, the transcription history or the list of silent videos could not be saved (the system's message: ${cause.system})`;
    case "system":
      return cause.system;
  }
}

export function failureAnswer(failure: FolderMoveFailure): string {
  const state =
    failure.state === "unchanged"
      ? "Every file is back where it was."
      : "The move is not finished. Its playlist shows where the files are and what to do next.";
  return `Moving the folder stopped at ${failure.path}: ${causeAnswer(failure.cause)}. ${state}`;
}

export function recordFaultAnswer(fault: FolderMoveRecordFault): string {
  const why = (() => {
    switch (fault.code) {
      case "json":
        return fault.system;
      case "version":
        return `it was written by another version of SubSmelt (record version ${fault.found}; this one reads version ${fault.reads})`;
      case "shape":
        return "it is not a folder move this version of SubSmelt knows";
      case "playlist":
        return "it names another playlist than the one it is filed under";
      case "folders":
        return `it names a folder that is not this playlist's own: ${fault.folder}`;
      case "files":
        return `it lists a file outside its folder: ${fault.file}`;
    }
  })();
  return `Its record cannot be read: ${why}`;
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
  unreadable: () =>
    "A folder of the move cannot be read, so SubSmelt does not know where its files are. Nothing was changed.",
  unknown_folders: () =>
    "The record of the move does not say which folders it used, so SubSmelt cannot look for files it left in them. Nothing was changed.",
};

export function forgetAnswer(report: FolderMoveReport): string {
  const { reason, files } = report.forget;
  if (report.blocked) return refusalAnswer(report.blocked).error;
  return reason ? FORGET_REASONS[reason](files) : "This move cannot be forgotten now.";
}

export const competingAnswer = (report: FolderMoveReport): string =>
  `Two different files hold one name between the old and the new folder: ${namedFiles(report.asFound!.competing)}. Move or rename one of each pair by hand, then try again. Nothing was changed.`;

export const AS_FOUND_CHANGED =
  "The files on disk are not as this list showed them. Look at the new list, then confirm again.";
