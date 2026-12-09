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
import { surveyRows } from "./forget.js";
import { readIntent, type Intent, type Phase } from "./intent.js";
import type { StoredMove } from "./move.js";
import { rootsOf, volumeAway, type FolderMoveDeps } from "./plan.js";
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
    .update(`${phase}\n${standing.states.join("\n")}`)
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

function forgetOf(intent: Readable, standing: Standing, away: boolean): FolderMoveReport["forget"] {
  if (away) return { allowed: false, reason: "volume_away", files: named([]) };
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

export async function folderMoveReport(deps: FolderMoveDeps, playlistId: string): Promise<FolderMoveReport | null> {
  const intent = readIntent(playlistId);
  if (!intent) return null;
  if (intent.kind === "unreadable") {
    const survey = await surveyRows(deps.store, playlistId);
    return {
      readable: false,
      files: null,
      canFinish: false,
      stoppedBy: [],
      asFound: null,
      forget: {
        allowed: survey.gone.length === 0,
        reason: survey.gone.length === 0 ? null : "not_on_disk",
        files: named(survey.gone),
      },
      error: intent.error,
    };
  }
  const roots = rootsOf(deps.store);
  const { standing } = await viewOf(intent.move, roots);
  const away = await volumeAway(intent.move, roots);
  // A changed file under both names is shown with the files changed at their old path, which it is.
  const { changed_linked, ...shown } = standing.counts;
  return {
    readable: true,
    files: { total: standing.total, ...shown, changed_old: shown.changed_old + changed_linked },
    canFinish: standing.status !== "stopped",
    stoppedBy: STOPPING.flatMap((state) => {
      const files = filesIn(intent.move, standing, state === "changed_old" ? [state, "changed_linked"] : [state]);
      return files.count > 0 ? [{ state, files }] : [];
    }),
    asFound: asFoundPlan(intent, standing, away),
    forget: forgetOf(intent, standing, away !== null),
    error: null,
  };
}
