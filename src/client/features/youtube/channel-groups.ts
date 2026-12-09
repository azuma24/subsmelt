import type { YoutubeChannelSummary, YoutubePlaylist } from "../../types";

/** The playlists shown under one channel; `channel` is null for those whose channel YouTube has not named yet. */
export interface ChannelGroup {
  channel: YoutubeChannelSummary | null;
  playlists: YoutubePlaylist[];
}

/**
 * The shown playlists under their channels, channels in the order given and playlists in theirs. A
 * channel none of whose playlists is shown is left out, and playlists of no known channel come last.
 */
export function groupByChannel(
  playlists: readonly YoutubePlaylist[],
  channels: readonly YoutubeChannelSummary[],
): ChannelGroup[] {
  const grouped = new Set<string>();
  const groups: ChannelGroup[] = [];
  for (const channel of channels) {
    const own = playlists.filter((playlist) => channel.playlistIds.includes(playlist.id) && !grouped.has(playlist.id));
    for (const playlist of own) grouped.add(playlist.id);
    if (own.length > 0) groups.push({ channel, playlists: own });
  }
  const rest = playlists.filter((playlist) => !grouped.has(playlist.id));
  return rest.length > 0 ? [...groups, { channel: null, playlists: rest }] : groups;
}

/** True when the search text is in the playlist's names or folder, or in its channel's name. */
export function matchesSearch(playlist: YoutubePlaylist, channelName: string | undefined, search: string): boolean {
  const text = `${playlist.title} ${playlist.youtubeTitle} ${playlist.folder} ${channelName ?? ""}`;
  return text.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase());
}
