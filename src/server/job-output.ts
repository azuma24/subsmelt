import { getJobOutputOwner } from "./db.js";
import { folderMoveHolding } from "./folder-move-lock.js";
import { removePartialOutput } from "./translator/engine.js";

/** A legacy duplicate may point at the partial output of a different job. */
export function removeJobPartialOutput(outputPath: string, ownerId?: number): void {
  // An unfinished folder move lists this file with the rest and stops if one is gone. It stays, and moves with them.
  if (folderMoveHolding(outputPath)) return;
  const owner = getJobOutputOwner(outputPath);
  if (!owner || (owner.id === ownerId && owner.status !== "translating")) removePartialOutput(outputPath);
}
