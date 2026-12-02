export type HoldReason = "over_limit" | "new_folder";

export interface HeldFolder {
  folder: string | null;
  reason: HoldReason;
  translations: number;
  transcriptions: number;
  notice: "shown" | "hidden";
}

export interface ScanHold {
  limit: number;
  folders: HeldFolder[];
}

export function heldCount(folder: HeldFolder): number {
  return folder.translations + folder.transcriptions;
}
