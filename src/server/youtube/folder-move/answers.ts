import type {
  BusyWork,
  FolderMoveFailure,
  FolderMoveRefusal,
  FolderMoveReport,
  FollowRef,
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

const TREE_ROOTS = { media: "the media folder", notes: "the notes folder", originals: "the correction backups" };

export function forgetAnswer(report: FolderMoveReport): string {
  const folders = report.forget.unresolved
    .map(({ tree, folder, files }) => `${files} in ${folder}${tree ? ` (${TREE_ROOTS[tree]})` : ""}`)
    .join("; ");
  return `The records name files that are not on disk: ${folders}. Put them back there, then try again.`;
}
