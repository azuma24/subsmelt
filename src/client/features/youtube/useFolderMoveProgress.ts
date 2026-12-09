import { useState } from "react";
import { useSSE } from "../../hooks/sse";

export interface FolderMoveProgress {
  done: number;
  total: number;
}

/** How far the running move of this playlist's folder is, as the server reports it; null before its first report. */
export function useFolderMoveProgress(playlistId: string | null): FolderMoveProgress | null {
  const [progress, setProgress] = useState<FolderMoveProgress | null>(null);
  useSSE((type, data) => {
    if (type !== "youtube:folder-move" || data.playlistId !== playlistId) return;
    if (typeof data.done === "number" && typeof data.total === "number")
      setProgress({ done: data.done, total: data.total });
  });
  return progress;
}
