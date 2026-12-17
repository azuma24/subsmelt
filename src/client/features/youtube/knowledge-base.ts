import {
  type LoadState,
  useLoadState,
  useYoutubeNotesQuery,
  useYoutubeNotesSyncStateQuery,
  useYoutubePlaylistsQuery,
  useYoutubeSecondBrainQuery,
  useYoutubeStatusQuery,
} from "../../hooks";
import type { YoutubeNotesFolder, YoutubeNotesSyncState } from "../../types";

export interface SharedPlaylist {
  id: string;
  title: string;
  folder: string;
  savedNotes: number;
  /** The folder also holds notes of a playlist that is not shared, so the allowlist leaves it out. */
  folderWithheld: boolean;
}

export type KnowledgeBaseShare =
  | { kind: "no-playlists" }
  | { kind: "none-shared" }
  | { kind: "shared"; playlists: SharedPlaylist[] };

export function knowledgeBaseShare(
  followed: number,
  selection: YoutubeNotesSyncState["selection"],
  counts: Record<string, { saved: number }>,
  withheld: ReadonlySet<string>,
): KnowledgeBaseShare {
  if (followed === 0) return { kind: "no-playlists" };
  if (selection.length === 0) return { kind: "none-shared" };
  const playlists = selection
    .map((p) => ({
      id: p.playlistId,
      title: p.title,
      folder: p.folder,
      savedNotes: counts[p.playlistId]?.saved ?? 0,
      folderWithheld: withheld.has(p.playlistId),
    }))
    .sort((a, b) => a.title.localeCompare(b.title));
  return { kind: "shared", playlists };
}

export const API_EXAMPLES = [
  { key: "syncState", path: "/api/youtube/notes/sync-state" },
  { key: "changes", path: "/api/youtube/notes/changes?limit=100" },
  { key: "note", path: "/api/youtube/notes/VIDEO_ID" },
  { key: "folders", path: "/api/youtube/second-brain" },
] as const;

export const curlCommand = (origin: string, path: string): string => `curl "${origin}${path}"`;

function combinedLoadState(states: LoadState[]): LoadState {
  const failed = states.find((state) => state.kind === "failed");
  if (failed) return failed;
  if (states.some((state) => state.kind === "loading")) return { kind: "loading" };
  const error = states.map((state) => (state.kind === "ready" ? state.error : null)).find(Boolean) ?? null;
  return { kind: "ready", error, placeholder: false };
}

export interface KnowledgeBaseShareQuery {
  state: LoadState;
  share: KnowledgeBaseShare | undefined;
  folder: YoutubeNotesFolder | undefined;
  retry: () => Promise<unknown>;
}

export function useKnowledgeBaseShare(): KnowledgeBaseShareQuery {
  const playlists = useYoutubePlaylistsQuery();
  const syncState = useYoutubeNotesSyncStateQuery();
  const notes = useYoutubeNotesQuery({ limit: 1, offset: 0 });
  const allowlist = useYoutubeSecondBrainQuery();
  const status = useYoutubeStatusQuery();
  const state = combinedLoadState([
    useLoadState(playlists),
    useLoadState(syncState),
    useLoadState(notes),
    useLoadState(allowlist),
    useLoadState(status),
  ]);
  const share =
    playlists.data && syncState.data && notes.data && allowlist.data
      ? knowledgeBaseShare(
          playlists.data.playlists.length,
          syncState.data.selection,
          notes.data.countsByPlaylist,
          new Set(allowlist.data.withheld.map((p) => p.id)),
        )
      : undefined;
  const queries = [playlists, syncState, notes, allowlist, status];
  return {
    state,
    share,
    folder: status.data?.notes,
    retry: () => Promise.all(queries.filter((query) => query.isError).map((query) => query.refetch())),
  };
}
