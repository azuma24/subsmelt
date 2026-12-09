import { useState } from "react";
import { FORM_CONTROL_CLS } from "../../ui/form-classes";
import { useTranslation } from "../../i18n";
import type { YoutubeChannelSummary, YoutubePlacementReport, YoutubePlaylist } from "../../types";
import { ActionButton, RowActionsMenu } from "../../ui/primitives";
import { ChannelHeader } from "./ChannelHeader";
import { groupByChannel, matchesSearch } from "./channel-groups";
import { CountChip, Tag } from "./parts";
import { usePlacementMove, waitText } from "./PlacementBanner";
import { availabilityLabel, followKind, profileLabel, relativeFromNow } from "./format";
import { countByFilter } from "./video-status";
import type { usePlaylistActions } from "./usePlaylistActions";
import { Icon } from "../../ui/Icon";

interface PlaylistListProps {
  playlists: YoutubePlaylist[];
  /** The channels the playlists belong to; a playlist in none of them has no known channel yet. */
  channels: YoutubeChannelSummary[];
  /** The playlists followed before channel folders that are still outside one; none on a new installation. */
  placement?: YoutubePlacementReport | undefined;
  /** The YouTube download folder, relative to the media root as the Library names folders. */
  downloadDir: string;
  noteCounts?: Record<string, { saved: number; blocked: number }> | undefined;
  actions: ReturnType<typeof usePlaylistActions>;
  onOpen: (playlist: YoutubePlaylist) => void;
  onEdit: (playlist: YoutubePlaylist) => void;
}

export function PlaylistList({
  playlists,
  channels,
  placement,
  downloadDir,
  noteCounts,
  actions,
  onOpen,
  onEdit,
}: PlaylistListProps) {
  const { t } = useTranslation();
  const [search, setSearch] = useState("");
  const [selectedOnly, setSelectedOnly] = useState(false);
  const channelName = (playlist: YoutubePlaylist) =>
    channels.find((channel) => channel.playlistIds.includes(playlist.id))?.name;
  const visible = playlists.filter(
    (p) => (!selectedOnly || p.secondBrainExport) && matchesSearch(p, channelName(p), search),
  );
  const groups = groupByChannel(visible, channels);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t("youtube.notes.searchPlaylists")}
          aria-label={t("youtube.notes.searchPlaylists")}
          className={`${FORM_CONTROL_CLS} min-h-touch min-w-[180px] flex-1`}
        />
        <button
          type="button"
          aria-pressed={selectedOnly}
          onClick={() => setSelectedOnly((v) => !v)}
          className={`min-h-touch rounded-sm border px-3 text-xs ${selectedOnly ? "border-accent text-accent" : "border-border text-muted"}`}
        >
          {t("youtube.knowledgeBase.shared")}
        </button>
      </div>
      {visible.length === 0 && (
        <p className="rounded-md border border-dashed border-border p-8 text-center text-sm text-muted">
          {t("youtube.noMatch")}
        </p>
      )}
      <div data-testid="primary-content" className="space-y-6">
        {groups.map(({ channel, playlists: own }) => (
          <section key={channel?.key ?? ""} className="space-y-3">
            {channel ? (
              <ChannelHeader channel={channel} shown={own.length} downloadDir={downloadDir} />
            ) : (
              <div className="border-b border-border pb-2">
                <h2 className="text-xl font-semibold leading-7 text-text">{t("youtube.channel.unknown")}</h2>
                <p className="text-xs leading-5 text-faint">{t("youtube.channel.unknownHint")}</p>
              </div>
            )}
            <ul className="space-y-3">
              {own.map((playlist) => (
                <PlaylistRow
                  key={playlist.id}
                  playlist={playlist}
                  placement={placement}
                  downloadDir={downloadDir}
                  noteCounts={noteCounts}
                  actions={actions}
                  onOpen={onOpen}
                  onEdit={onEdit}
                />
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}

/** The mark and the move of a playlist still in the folder it had before channel folders. Nothing for any other. */
function OldFolderLine({ playlist, placement }: { playlist: YoutubePlaylist; placement: YoutubePlacementReport }) {
  const { t } = useTranslation();
  const { busy, move } = usePlacementMove();
  const pending = placement.pending.find((each) => each.playlistId === playlist.id);
  if (!pending) return null;
  const entry = placement.entries.find((each) => each.playlistId === playlist.id);
  const why = entry?.wait
    ? waitText(t, entry)
    : pending.to === null
      ? t("youtube.placement.wait.channel_unknown")
      : null;
  const movable = pending.to !== null && entry?.wait?.code !== "stopped" && !placement.running;
  return (
    <div className="space-y-1">
      {why && <p className="break-words text-xs leading-5 text-warning">{why}</p>}
      {movable && (
        <ActionButton variant="ghost" size="sm" onClick={() => void move([playlist.id])} busy={busy}>
          {t("youtube.channel.moveIntoFolder")}
        </ActionButton>
      )}
    </div>
  );
}

function PlaylistRow({
  playlist,
  placement,
  downloadDir,
  noteCounts,
  actions,
  onOpen,
  onEdit,
}: { playlist: YoutubePlaylist } & Omit<PlaylistListProps, "playlists" | "channels">) {
  const { t, i18n } = useTranslation();
  const counts = countByFilter(playlist.counts.byStatus);
  const notes = noteCounts?.[playlist.id];
  const availability = availabilityLabel(playlist.sync.availability, t);
  const checking = actions.isChecking(playlist);
  const meta = [
    `${downloadDir}/${playlist.folder}`,
    playlist.sync.lastCheckedAt
      ? t("youtube.checkedAgo", { time: relativeFromNow(playlist.sync.lastCheckedAt, i18n.language) })
      : t("youtube.notChecked"),
    playlist.sync.lastCheckedAt && playlist.sync.nextCheckAt
      ? t("youtube.nextCheckIn", { time: relativeFromNow(playlist.sync.nextCheckAt, i18n.language) })
      : null,
  ].filter(Boolean);

  return (
    <li className="flex flex-col gap-3 rounded-md border border-border bg-surface p-4 md:flex-row md:items-start md:justify-between md:p-4">
      <div className="min-w-0 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onOpen(playlist)}
            className="min-h-touch text-left text-base font-semibold text-text underline-offset-4 hover:text-accent hover:underline"
          >
            {playlist.title}
          </button>
          {followKind(playlist.id) === "channel" && <Tag>{t("youtube.channelTag")}</Tag>}
          {availability && <Tag>{availability}</Tag>}
          <Tag>{profileLabel(playlist.media, t)}</Tag>
          <Tag>{playlist.mode === "auto" ? t("youtube.modeAuto") : t("youtube.modeManual")}</Tag>
          {playlist.secondBrainExport && <Tag>{t("youtube.knowledgeBase.shared")}</Tag>}
          {placement?.pending.some((each) => each.playlistId === playlist.id) && (
            <Tag>{t("youtube.channel.oldFolder")}</Tag>
          )}
        </div>
        {playlist.title !== playlist.youtubeTitle && (
          <p className="break-words text-xs leading-5 text-muted">
            {t("youtube.onYoutube", { title: playlist.youtubeTitle })}
          </p>
        )}
        <p className="break-words text-xs leading-5 text-faint">{meta.join(" · ")}</p>
        {placement && <OldFolderLine playlist={playlist} placement={placement} />}
        {playlist.sync.lastError && (
          <p className="break-words text-xs leading-5 text-danger">
            <Icon name="error" />
            {t("youtube.toast.checkFailed", { error: playlist.sync.lastError })}
          </p>
        )}
        <div className="flex flex-wrap gap-2 pt-1">
          {notes && notes.blocked > 0 && <CountChip n={notes.blocked} label={t("youtube.notes.blocked")} tone="bad" />}
          {notes && notes.saved > 0 && <CountChip n={notes.saved} label={t("youtube.notes.saved")} tone="ok" />}
          {counts.done > 0 && <CountChip n={counts.done} label={t("youtube.tabs.done")} tone="ok" />}
          {counts.run > 0 && <CountChip n={counts.run} label={t("youtube.tabs.run")} tone="run" />}
          {counts.wait > 0 && <CountChip n={counts.wait} label={t("youtube.tabs.wait")} />}
          {counts.bad > 0 && <CountChip n={counts.bad} label={t("youtube.tabs.bad")} tone="bad" />}
          {counts.off > 0 && <CountChip n={counts.off} label={t("youtube.tabs.off")} />}
          {playlist.counts.removed > 0 && <CountChip n={playlist.counts.removed} label={t("youtube.removedCount")} />}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <ActionButton variant="ghost" size="sm" onClick={() => void actions.checkNow(playlist)} busy={checking}>
          {checking ? t("youtube.checking") : t("youtube.checkNow")}
        </ActionButton>
        <RowActionsMenu
          items={[
            { label: t("common.edit"), onClick: () => onEdit(playlist) },
            { label: t("youtube.unfollow"), onClick: () => void actions.unfollow(playlist), danger: true },
          ]}
        />
      </div>
    </li>
  );
}
