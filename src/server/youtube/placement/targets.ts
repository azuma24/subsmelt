import { folderKey } from "../../../shared/youtube-folders.js";
import { underChannelFolder, type YoutubeChannel } from "../../../shared/youtube-channels.js";
import { UPLOADS_FOLDER } from "../channels.js";
import type { PlaceTarget } from "../folder-move/own-folders.js";
import { folderFromTitle, type YoutubePlaylist } from "../playlists.js";
import { isChannelUploads } from "../urls.js";

type Named = Pick<YoutubePlaylist, "id" | "title" | "youtubeTitle" | "folder">;

/** Where a waiting playlist goes. `to` is null when its channel is not known or it is already in place. */
export interface PlacementTarget {
  playlist: YoutubePlaylist;
  channel: YoutubeChannel | null;
  to: PlaceTarget | null;
  inPlace: boolean;
}

const MAX_NUMBERED = 1000;

/** The first name no follow uses under the channel's folder: each candidate as it is, then the first with a number. */
function firstFree(channelFolder: string, names: readonly string[], taken: (folder: string) => boolean): string {
  const free = names.find((name) => !taken(`${channelFolder}/${name}`));
  if (free) return free;
  for (let n = 2; n < MAX_NUMBERED; n++) {
    const numbered = `${names[0]} (${n})`;
    if (!taken(`${channelFolder}/${numbered}`)) return numbered;
  }
  return `${names[0]} (${MAX_NUMBERED})`;
}

const ownTitle = (playlist: Named): string =>
  isChannelUploads(playlist.id) ? UPLOADS_FOLDER : folderFromTitle(playlist.youtubeTitle, playlist.id);

/**
 * The folder name a playlist keeps below its channel's folder: the last part of the folder it has, which
 * may be a name the owner gave it. Only a folder that is named like the channel itself takes the
 * playlist's own title instead, so "Serenity" becomes "Serenity/Latest" and not "Serenity/Serenity".
 */
export function playlistPart(playlist: Named, channelFolder: string, taken: (folder: string) => boolean): string {
  const parts = playlist.folder.split("/");
  const kept = parts.at(-1)!;
  const namedLikeChannel = parts.length === 1 && folderKey(kept) === folderKey(channelFolder);
  const names = namedLikeChannel ? [ownTitle(playlist), kept] : [kept];
  return firstFree(channelFolder, [...names, folderFromTitle(playlist.title, playlist.id)], taken);
}

/** The folder a playlist followed now starts in: its channel's folder and its own title below it. */
export function followFolder(
  playlist: Pick<Named, "id" | "youtubeTitle">,
  channelFolder: string,
  taken: (folder: string) => boolean,
): string {
  const name = isChannelUploads(playlist.id) ? UPLOADS_FOLDER : folderFromTitle(playlist.youtubeTitle, playlist.id);
  return `${channelFolder}/${firstFree(channelFolder, [name], taken)}`;
}

/**
 * Where every waiting playlist goes, decided together so that no two of them, and no follow already
 * there, get one folder. It reads nothing: the same follows and channels always give the same targets.
 */
export function planTargets(
  waiting: readonly YoutubePlaylist[],
  follows: readonly YoutubePlaylist[],
  channelOf: (playlistId: string) => YoutubeChannel | null,
): PlacementTarget[] {
  const assigned = new Set<string>();
  return waiting.map((playlist): PlacementTarget => {
    const channel = channelOf(playlist.id);
    if (!channel) return { playlist, channel, to: null, inPlace: false };
    if (underChannelFolder(playlist.folder, channel.folder)) return { playlist, channel, to: null, inPlace: true };
    const taken = (folder: string) =>
      assigned.has(folderKey(folder)) ||
      follows.some((other) => other.id !== playlist.id && folderKey(other.folder) === folderKey(folder));
    const name = playlistPart(playlist, channel.folder, taken);
    assigned.add(folderKey(`${channel.folder}/${name}`));
    return { playlist, channel, to: { channel: channel.folder, name }, inPlace: false };
  });
}
