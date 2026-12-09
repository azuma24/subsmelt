import crypto from "node:crypto";
import {
  NAMED_FILES_SHOWN,
  type FinishAsFoundPlan,
  type FolderMoveFileState,
  type FolderMoveRefusal,
  type FolderMoveReport,
  type NamedFiles,
} from "../../../shared/youtube-folders.js";
import { COMPETING, type EntryState, type Standing } from "./classify.js";
import { DiskFault } from "./disk.js";
import { surveyRows } from "./forget.js";
import { readIntent, type Intent, type Phase } from "./intent.js";
import type { StoredMove } from "./move.js";
import { faultRefusal, rootsOf, volumeAway, type FolderMoveDeps } from "./plan.js";
import { viewOf } from "./steps.js";

type Readable = Extract<Intent, { kind: "readable" }>;

export function named(all: readonly string[]): NamedFiles {
  return { count: all.length, names: all.slice(0, NAMED_FILES_SHOWN) };
}

function filesIn(move: StoredMove, standing: Standing, states: readonly EntryState[]): NamedFiles {
  const atNew: readonly EntryState[] = ["new", "changed_new", "shadowed"];
  return named(
    move.entries.flatMap((entry, index) => {
      const state = standing.states[index]!;
      return states.includes(state) ? [atNew.includes(state) ? entry.to : entry.from] : [];
    }),
  );
}

export const tokenOf = (phase: Phase, standing: Standing): string =>
  crypto
    .createHash("sha256")
    .update([phase, ...standing.states].join("\n"))
    .digest("hex")
    .slice(0, 16);

export function asFoundPlan(
  intent: Readable,
  standing: Standing,
  refusal: FolderMoveRefusal | null,
): FinishAsFoundPlan {
  const { move } = intent;
  return {
    token: tokenOf(intent.phase, standing),
    move: filesIn(move, standing, ["old", "linked"]),
    changed: filesIn(move, standing, ["changed_old", "changed_linked", "changed_new"]),
    missing: filesIn(move, standing, ["missing"]),
    competing: filesIn(move, standing, COMPETING),
    refusal,
  };
}

const STOPPING: readonly FolderMoveFileState[] = [
  "missing",
  "changed_old",
  "changed_new",
  "both",
  "blocked",
  "shadowed",
  "conflict",
];

function forgetOf(intent: Readable, standing: Standing, away: FolderMoveRefusal | null): FolderMoveReport["forget"] {
  if (away)
    return { allowed: false, reason: away.code === "unreadable" ? "unreadable" : "volume_away", files: named([]) };
  const elsewhere: readonly EntryState[] =
    intent.phase === "committed"
      ? ["old", "linked", "changed_old", "changed_linked", "both", "blocked", "shadowed", "conflict"]
      : ["new", "linked", "changed_new", "changed_linked", "both", "blocked", "shadowed", "conflict"];
  const end = intent.phase === "committed" ? "from" : "to";
  const files = named(
    intent.move.entries.flatMap((entry, index) => (elsewhere.includes(standing.states[index]!) ? [entry[end]] : [])),
  );
  return { allowed: files.count === 0, reason: files.count === 0 ? null : "in_other_folder", files };
}

/** What is known of a move whose record cannot be read: whether the playlist's own rows and folders are in order. */
async function rowsReport(deps: FolderMoveDeps, intent: Exclude<Intent, Readable>): Promise<FolderMoveReport> {
  const survey = await surveyRows(deps.store, intent.playlistId, rootsOf(deps.store));
  const [reason, files] =
    survey.gone.length > 0
      ? (["not_on_disk", survey.gone] as const)
      : survey.stranded.length > 0
        ? (["in_other_folder", survey.stranded] as const)
        : survey.looked
          ? ([null, []] as const)
          : (["unknown_folders", []] as const);
  return {
    readable: false,
    blocked: null,
    files: null,
    canFinish: false,
    stoppedBy: [],
    asFound: null,
    forget: { allowed: reason === null, reason, files: named(files) },
    fault: intent.fault,
  };
}

async function diskReport(deps: FolderMoveDeps, intent: Readable): Promise<FolderMoveReport> {
  const roots = rootsOf(deps.store);
  const { standing } = await viewOf(intent.move, roots);
  const away = await volumeAway(intent.move, roots);
  // A changed file under both names is shown with the files changed at their old path, which it is.
  const { changed_linked, ...shown } = standing.counts;
  return {
    readable: true,
    blocked: null,
    files: { total: standing.total, ...shown, changed_old: shown.changed_old + changed_linked },
    canFinish: standing.status !== "stopped",
    stoppedBy: STOPPING.flatMap((state) => {
      const files = filesIn(intent.move, standing, state === "changed_old" ? [state, "changed_linked"] : [state]);
      return files.count > 0 ? [{ state, files }] : [];
    }),
    asFound: asFoundPlan(intent, standing, away),
    forget: forgetOf(intent, standing, away),
    fault: null,
  };
}

/**
 * Where a move that has not finished stands, read from the disk. A disk that refuses the reading gives a
 * report that says so and counts no file: a folder that cannot be read is not an empty one.
 */
export async function folderMoveReport(deps: FolderMoveDeps, playlistId: string): Promise<FolderMoveReport | null> {
  const intent = readIntent(playlistId);
  if (!intent) return null;
  try {
    return await (intent.kind === "unreadable" ? rowsReport(deps, intent) : diskReport(deps, intent));
  } catch (error) {
    if (!(error instanceof DiskFault)) throw error;
    return {
      readable: intent.kind === "readable",
      blocked: faultRefusal(rootsOf(deps.store), error),
      files: null,
      canFinish: false,
      stoppedBy: [],
      asFound: null,
      forget: { allowed: false, reason: "unreadable", files: named([]) },
      fault: intent.kind === "unreadable" ? intent.fault : null,
    };
  }
}
