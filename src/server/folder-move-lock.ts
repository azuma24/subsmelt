import { recordedHolds } from "./youtube/folder-move/intent.js";

export interface RunningFolderMove {
  playlistId: string;
  done: number;
  total: number;
}

/**
 * What a move that has not finished keeps every writer out of: the files it lists and its new folder.
 * It stands from the moment the move takes the lock until its record is gone, across restarts.
 */
export interface FolderMoveHold {
  playlistId: string;
  title: string;
  /** True for a file, by its full path, that the move may still rename or that sits where its files go. */
  covers(file: string): boolean;
}

export const heldMessage = (hold: Pick<FolderMoveHold, "title">): string =>
  `The folder of the playlist ${hold.title} is being moved and the move has not finished. Finish the move on that playlist, then try again.`;

export class HeldByFolderMove extends Error {
  readonly code = "folder_move_pending";
  constructor(readonly hold: FolderMoveHold) {
    super(heldMessage(hold));
    this.name = "HeldByFolderMove";
  }
}

let running: RunningFolderMove | null = null;
let runningHold: FolderMoveHold | null = null;
/** Moves a run has decided on and not reached yet: nothing may write into a folder that waits its turn. */
let queuedHolds: readonly FolderMoveHold[] = [];

export function holdQueuedMoves(holds: readonly FolderMoveHold[]): void {
  queuedHolds = holds;
}

export function releaseQueuedMove(playlistId: string): void {
  queuedHolds = queuedHolds.filter((hold) => hold.playlistId !== playlistId);
}

export function folderMoveHolding(file: string): FolderMoveHold | null {
  if (runningHold?.covers(file)) return runningHold;
  return [...recordedHolds(), ...queuedHolds].find((hold) => hold.covers(file)) ?? null;
}

export function folderMoveHoldingAny(files: readonly (string | null | undefined)[]): FolderMoveHold | null {
  for (const file of files) {
    const hold = file ? folderMoveHolding(file) : null;
    if (hold) return hold;
  }
  return null;
}

export function assertNotHeld(file: string): void {
  const hold = folderMoveHolding(file);
  if (hold) throw new HeldByFolderMove(hold);
}

export function folderMoveOfPlaylist(playlistId: string): FolderMoveHold | null {
  if (runningHold?.playlistId === playlistId) return runningHold;
  return [...recordedHolds(), ...queuedHolds].find((hold) => hold.playlistId === playlistId) ?? null;
}
let moves = 0;
let waiting: (() => void)[] = [];

export const folderMoveRunning = (): Readonly<RunningFolderMove> | null => running;

/** Changes whenever a move starts, so a scan can tell that its walk of the library is out of date. */
export const folderMoveCount = (): number => moves;

/** Resolves once no move runs. The caller starts its work without another wait, so none can begin in between. */
export async function untilNoFolderMove(): Promise<void> {
  while (running) await new Promise<void>((resolve) => waiting.push(resolve));
}

let changing = 0;
let settled: (() => void)[] = [];

/**
 * Runs work that changes a file in place, such as setting its time, once no move runs. A move lists each
 * file's size and time before it renames any, so it waits for this work to end before it reads them.
 */
export async function changingFiles<T>(work: () => Promise<T>): Promise<T> {
  // Checked and counted without a wait in between, so a move that takes the lock next sees this work.
  while (running) await untilNoFolderMove();
  changing++;
  try {
    return await work();
  } finally {
    if (--changing === 0) {
      const resume = settled;
      settled = [];
      for (const wake of resume) wake();
    }
  }
}

/** For the holder of the lock: resolves once the work that started before the lock was taken has ended. */
export async function untilFilesSettle(): Promise<void> {
  while (changing > 0) await new Promise<void>((resolve) => settled.push(resolve));
}

export interface FolderMoveLock {
  progress(done: number, total: number): void;
  release(): void;
}

/** Takes the lock, or returns null while another move holds it. The hold stands from this call on, before any wait. */
export function takeFolderMoveLock(playlistId: string, hold: FolderMoveHold | null = null): FolderMoveLock | null {
  if (running) return null;
  const mine: RunningFolderMove = { playlistId, done: 0, total: 0 };
  running = mine;
  runningHold = hold;
  moves++;
  return {
    progress(done, total) {
      mine.done = done;
      mine.total = total;
    },
    release() {
      if (running !== mine) return;
      running = null;
      runningHold = null;
      const resume = waiting;
      waiting = [];
      for (const wake of resume) wake();
    },
  };
}
