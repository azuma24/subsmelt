/**
 * Held while a folder move renames files and rewrites its records. The move waits on the disk between
 * renames, so everything that could start work on those files waits here instead: a translation claim,
 * a transcription, a scan that adds jobs, a YouTube download or subtitle step.
 */
export interface RunningFolderMove {
  playlistId: string;
  done: number;
  total: number;
}

let running: RunningFolderMove | null = null;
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

/** Takes the lock, or returns null while another move holds it. */
export function takeFolderMoveLock(playlistId: string): FolderMoveLock | null {
  if (running) return null;
  const mine: RunningFolderMove = { playlistId, done: 0, total: 0 };
  running = mine;
  moves++;
  return {
    progress(done, total) {
      mine.done = done;
      mine.total = total;
    },
    release() {
      if (running !== mine) return;
      running = null;
      const resume = waiting;
      waiting = [];
      for (const wake of resume) wake();
    },
  };
}
