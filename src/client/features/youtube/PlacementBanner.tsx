import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import * as api from "../../api";
import { useTranslation, type TFunction } from "../../i18n";
import { getErrorMessage } from "../../lib/errors";
import type { YoutubePlacementEntry, YoutubePlacementReport } from "../../types";
import { useConfirm } from "../../ui/ConfirmModal";
import { ActionButton } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";
import { failureText, refusalText } from "./folder-move-text";

/** Enough to see what waits without the banner pushing the playlists off the screen. */
const ENTRIES_SHOWN = 8;

type Standing = "running" | "refused" | "waiting" | "idle";

/** What the banner shows; null when no playlist can be moved, as on a new installation or after the last move. */
export function placementStanding(report: YoutubePlacementReport): Standing | null {
  if (report.running) return "running";
  if (!report.pending.some((each) => each.to !== null)) return null;
  if (report.refusal) return "refused";
  return report.entries.some((entry) => entry.wait && entry.wait.code !== "channel_unknown") ? "waiting" : "idle";
}

const TONE: Record<Standing, { box: string; role: "status" | "alert" }> = {
  running: { box: "border-accent-line bg-accent-soft", role: "status" },
  refused: { box: "border-danger-line bg-danger-soft", role: "alert" },
  waiting: { box: "border-warning-line bg-warning-soft", role: "status" },
  idle: { box: "border-border bg-surface-raised", role: "status" },
};

/** Why a playlist asked to move is not in its channel's folder, in the reader's language. */
export function waitText(t: TFunction, entry: YoutubePlacementEntry): string {
  const wait = entry.wait;
  if (!wait) return t(`youtube.placement.state.${entry.state === "moving" ? "moving" : "queued"}`);
  switch (wait.code) {
    case "channel_unknown":
    case "not_run":
      return t(`youtube.placement.wait.${wait.code}`);
    case "no_hard_links":
      return t("youtube.placement.wait.no_hard_links", { path: wait.path });
    case "refused":
      return wait.refusals[0] ? refusalText(t, wait.refusals[0]) : t("youtube.placement.wait.not_run");
    case "stopped":
      if (wait.failure) return failureText(t, wait.failure);
      return wait.error
        ? t("youtube.placement.wait.error", { error: wait.error })
        : t("youtube.placement.wait.stopped");
  }
}

/** Asks for a move of playlists into their channel folders, and says so when it could not be asked. */
export function usePlacementMove() {
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const move = async (playlistIds?: string[], withoutLinks = false) => {
    setBusy(true);
    try {
      await api.moveYoutubeIntoChannelFolders(playlistIds, withoutLinks);
    } catch (error) {
      addToast(getErrorMessage(error), "error");
    } finally {
      setBusy(false);
      void queryClient.invalidateQueries({ queryKey: ["youtube"] });
    }
  };
  return { busy, move };
}

interface PlacementBannerProps {
  report: YoutubePlacementReport | undefined;
  onOpen: (playlistId: string) => void;
}

/**
 * Offers to move the playlists followed before channel folders into them, and says what the last move
 * came to. It renders nothing when no playlist is left to move.
 */
export function PlacementBanner({ report, onOpen }: PlacementBannerProps) {
  const { t } = useTranslation();
  const { confirm } = useConfirm();
  const { busy, move } = usePlacementMove();
  const standing = report ? placementStanding(report) : null;
  if (!report || !standing) return null;

  const withoutLinks = async () => {
    const sure = await confirm({
      title: t("youtube.placement.withoutLinks.title"),
      message: t("youtube.placement.withoutLinks.message"),
      confirmLabel: t("youtube.placement.withoutLinks.action"),
      danger: true,
    });
    if (sure) await move(undefined, true);
  };

  const shown =
    standing === "running"
      ? report.entries.filter((entry) => entry.state !== "waiting")
      : standing === "idle"
        ? []
        : report.entries.filter((entry) => entry.wait?.code !== "channel_unknown");
  const listed = shown.slice(0, ENTRIES_SHOWN);
  const movable = report.pending.filter((each) => each.to !== null).length;
  const noLinks = report.entries.some((entry) => entry.wait?.code === "no_hard_links");
  const tone = TONE[standing];

  return (
    <section
      role={tone.role}
      aria-label={t("youtube.placement.label")}
      className={`space-y-3 rounded-md border px-4 py-3 ${tone.box}`}
    >
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div className="min-w-0 space-y-1 md:flex-1">
          <h2 className="text-base font-semibold leading-6 text-text">
            {t(`youtube.placement.title.${standing}`, { count: standing === "waiting" ? shown.length : movable })}
          </h2>
          <p className="text-sm leading-6 text-muted">
            {standing === "refused" && report.refusal
              ? refusalText(t, report.refusal)
              : t(`youtube.placement.body.${standing}`, { count: report.moved.length })}
          </p>
        </div>
        {standing !== "running" && (
          <div className="flex flex-wrap gap-2 md:shrink-0 md:justify-end">
            {noLinks && (
              <ActionButton variant="quiet" size="sm" onClick={() => void withoutLinks()} disabled={busy}>
                {t("youtube.placement.withoutLinks.action")}
              </ActionButton>
            )}
            <ActionButton size="sm" onClick={() => void move()} busy={busy}>
              {t("youtube.placement.moveAll")}
            </ActionButton>
          </div>
        )}
      </div>
      {listed.length > 0 && (
        <ul className="divide-y divide-border rounded-sm border border-border bg-surface">
          {listed.map((entry) => (
            <li key={entry.playlistId} className="px-3 py-2">
              <button
                type="button"
                onClick={() => onOpen(entry.playlistId)}
                className="min-h-touch text-left text-sm font-medium text-text underline-offset-4 hover:text-accent hover:underline"
              >
                {entry.channel ? `${entry.channel} · ${entry.title}` : entry.title}
              </button>
              <p className="break-words font-mono text-xs leading-5 text-faint">
                {entry.to ? `${entry.from} → ${entry.to}` : entry.from}
                {entry.files !== null && (
                  <span className="font-sans"> · {t("youtube.placement.files", { count: entry.files })}</span>
                )}
              </p>
              <p className="break-words text-xs leading-5 text-muted">{waitText(t, entry)}</p>
            </li>
          ))}
          {shown.length > listed.length && (
            <li className="px-3 py-2 text-xs leading-5 text-muted">
              {t("youtube.placement.more", { count: shown.length - listed.length })}
            </li>
          )}
        </ul>
      )}
    </section>
  );
}
