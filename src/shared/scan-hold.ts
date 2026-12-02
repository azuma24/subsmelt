export interface HeldFolder {
  /** null for files directly in the media folder. */
  folder: string | null;
  translations: number;
  transcriptions: number;
}

export interface HeldScan {
  limit: number;
  folders: HeldFolder[];
}

export type ScanHold = { status: "clear" } | { status: "held" | "dismissed"; scan: HeldScan };

export function heldTotal(scan: HeldScan): number {
  return scan.folders.reduce((sum, folder) => sum + folder.translations + folder.transcriptions, 0);
}
