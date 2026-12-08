import type { Cooldown } from "./store.js";

export type Lane = <T>(task: () => Promise<T>) => Promise<T>;

/** Runs tasks one at a time, in the order they were handed in. */
function serialLane(): Lane {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };
}

/**
 * yt-dlp calls that reach YouTube run on two lanes, one call at a time on
 * each. The video lane takes a video's download and its caption fetches,
 * which can hold it for an hour. The metadata lane takes the short calls a
 * person may be waiting on (a preview, a check, a date lookup), so they never
 * queue behind a download. A download spends its time on YouTube's media
 * servers, so at most one listing beside it adds little. Both lanes refuse
 * calls during a cooldown and either one can start it.
 */
export const onVideoLane = serialLane();
export const onMetadataLane = serialLane();

export class CooldownError extends Error {
  constructor(readonly cooldown: Cooldown) {
    super(`YouTube asked SubSmelt to slow down. Requests to YouTube pause until ${cooldown.until}`);
    this.name = "CooldownError";
  }
}
