import type { Express, Response } from "express";
import { logger } from "../logger.js";
import { broadcast } from "../sse.js";
import type { YoutubeChannel } from "../../shared/youtube-channels.js";
import { channelSummaries, findChannel, isPlaced, renameChannelFolder } from "../youtube/channels.js";
import type { FolderMoveDeps } from "../youtube/folder-move/index.js";
import { pendingMove } from "../youtube/folder-move/intent.js";
import { keepPlacement, placementReport, placementRunning, startPlacement } from "../youtube/placement/run.js";
import { findPlaylist, readPlaylists, savePlaylist } from "../youtube/playlists.js";
import { isPlaylistId } from "../youtube/urls.js";

const RUNNING = "Playlists are being moved into their channels' folders. Try again when that has finished.";
const RENAME_REFUSED = {
  same_folder: "The channel already uses this folder",
  respelled:
    "The new name differs from the old one only in case or spelling. Rename the folder to another name first, then to this one.",
} as const;

function withChannel(res: Response, key: string): YoutubeChannel | null {
  const channel = findChannel(key);
  if (!channel) res.status(404).json({ error: "No followed playlist belongs to this channel" });
  return channel ?? null;
}

/**
 * The channels of the followed playlists, the move of playlists into Channel/Playlist folders, and the
 * two things set for a whole channel: its folder and whether its playlists are shared.
 */
export function registerYoutubeChannelRoutes(app: Express, deps: FolderMoveDeps, afterMove: () => void): void {
  const start = (withoutLinks = false) => startPlacement(deps, { withoutLinks, afterRun: afterMove });

  app.get("/api/youtube/channels", (_req, res) => {
    res.json({ channels: channelSummaries(readPlaylists()) });
  });

  app.get("/api/youtube/placement", (_req, res) => {
    res.json(placementReport());
  });

  // The run goes on after the answer: the report and its events say how far it is.
  app.post("/api/youtube/placement/continue", (req, res) => {
    if (!start(req.body?.withoutLinks === true)) return res.status(409).json({ error: RUNNING, code: "running" });
    res.status(202).json(placementReport());
  });

  app.post("/api/youtube/placement/:id/keep", (req, res) => {
    const playlist = isPlaylistId(req.params.id) ? findPlaylist(req.params.id) : undefined;
    if (!playlist) return res.status(404).json({ error: "This playlist is not followed" });
    if (placementRunning()) return res.status(409).json({ error: RUNNING, code: "running" });
    if (!isPlaced(playlist.id)) {
      keepPlacement(deps, playlist.id);
      logger.info("youtube", `${playlist.title} stays in the folder ${playlist.folder}, as chosen on the YouTube page`);
    }
    res.json(placementReport());
  });

  app.put("/api/youtube/channels/:key/sharing", (req, res) => {
    const channel = withChannel(res, req.params.key);
    if (!channel) return;
    const shared: unknown = req.body?.shared;
    if (typeof shared !== "boolean") return res.status(400).json({ error: "shared must be true or false" });
    const follows = readPlaylists();
    const own = channelSummaries(follows).find((summary) => summary.key === channel.key)?.playlistIds ?? [];
    for (const playlist of follows)
      if (own.includes(playlist.id) && playlist.secondBrainExport !== shared) {
        savePlaylist({ ...playlist, secondBrainExport: shared });
        broadcast("youtube:playlist", { playlistId: playlist.id });
      }
    logger.info(
      "youtube",
      `${shared ? "Shared" : "Stopped sharing"} the ${own.length} followed playlists of ${channel.name} with the knowledge base`,
    );
    res.json({ channels: channelSummaries(readPlaylists()) });
  });

  app.put("/api/youtube/channels/:key/folder", (req, res) => {
    const channel = withChannel(res, req.params.key);
    if (!channel) return;
    if (placementRunning()) return res.status(409).json({ error: RUNNING, code: "running" });
    const follows = readPlaylists();
    const stopped = channelSummaries(follows)
      .find((summary) => summary.key === channel.key)
      ?.playlistIds.find((id) => pendingMove(id));
    if (stopped)
      return res.status(409).json({
        error: `A folder move of ${findPlaylist(stopped)?.title ?? stopped} did not finish. Finish it on that playlist first.`,
        code: "move_pending",
      });
    const renamed = renameChannelFolder(channel.key, req.body?.folder, follows);
    if (!renamed.ok) {
      const error =
        renamed.code === "invalid_name"
          ? renamed.error
          : renamed.code === "folder_in_use"
            ? `The channel ${renamed.by.name} already uses the folder ${renamed.by.folder}`
            : RENAME_REFUSED[renamed.code];
      return res.status(renamed.code === "invalid_name" ? 400 : 409).json({ error, code: renamed.code });
    }
    logger.info(
      "youtube",
      `The folder of the channel ${channel.name} is now ${renamed.channel.folder}; ${renamed.waiting.length} playlists move there from ${channel.folder}`,
    );
    start();
    res.status(202).json({ channel: renamed.channel, placement: placementReport() });
  });
}
