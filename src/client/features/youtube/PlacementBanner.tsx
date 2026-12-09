import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import * as api from "../../api";
import { useYoutubePlacementQuery } from "../../hooks";
import { useTranslation, type TFunction } from "../../i18n";
import { getErrorMessage } from "../../lib/errors";
import type { YoutubePlacementEntry, YoutubePlacementReport } from "../../types";
import { useConfirm } from "../../ui/ConfirmModal";
import { ActionButton } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";
import { failureText, refusalText } from "./folder-move-text";

/** Enough to see what waits without the banner pushing the playlists off the screen. */
const ENTRIES_SHOWN = 8;

type Standing = "running" | "refused" | "waiting" | "moved";

function standingOf(report: YoutubePlacementReport): Standing | null {
  if (report.running) return "running";
  if (report.refusal) return "refused";
  if (report.entries.length > 0) return "waiting";
  return report.moved.length > 0 ? "moved" : null;
}

const TONE: Record<Standing, { box: string; role: "status" | "alert" }> = {
  running: { box: "border-accent-line bg-accent-soft", role: "status" },
  refused: { box: "border-danger-line bg-danger-soft", role: "alert" },
  waiting: { box: "border-warning-line bg-warning-soft", role: "status" },
  moved: { box: "border-success-line bg-surface-raised", role: "status" },
};

/** Why a playlist is not in its channel's folder, in the reader's language. */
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

interface PlacementBannerProps {
  onOpen: (playlistId: string) => void;
}

/** The report of the move of playlists into Channel/Playlist folders: how many moved, which wait and why. */
export function PlacementBanner({ onOpen }: PlacementBannerProps) {
  const { t } = useTranslation();
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const queryClient = useQueryClient();
  const report = useYoutubePlacementQuery().data;
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState(0);
  const standing = report ? standingOf(report) : null;
  if (!report || !standing) return null;
  if (standing === "moved" && dismissed >= report.moved.length) return null;

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      addToast(getErrorMessage(error), "error");
    } finally {
      setBusy(false);
      void queryClient.invalidateQueries({ queryKey: ["youtube"] });
    }
  };
  const withoutLinks = async () => {
    const sure = await confirm({
      title: t("youtube.placement.withoutLinks.title"),
      message: t("youtube.placement.withoutLinks.message"),
      confirmLabel: t("youtube.placement.withoutLinks.action"),
      danger: true,
    });
    if (sure) await act(() => api.continueYoutubePlacement(true));
  };

  const moving = report.entries.filter((entry) => entry.state !== "waiting");
  const listed = (standing === "running" ? moving : report.entries).slice(0, ENTRIES_SHOWN);
  const more = (standing === "running" ? moving : report.entries).length - listed.length;
  const noLinks = report.entries.some((entry) => entry.wait?.code === "no_hard_links");
  const movable = report.entries.some((entry) => entry.wait?.code !== "channel_unknown");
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
            {t(`youtube.placement.title.${standing}`, {
              count: standing === "moved" ? report.moved.length : report.entries.length,
            })}
          </h2>
          <p className="text-sm leading-6 text-muted">
            {standing === "refused" && report.refusal
              ? refusalText(t, report.refusal)
              : t(`youtube.placement.body.${standing}`, { count: report.moved.length })}
          </p>
        </div>
        <div className="flex flex-wrap gap-2 md:shrink-0 md:justify-end">
          {standing === "moved" && (
            <ActionButton variant="quiet" size="sm" onClick={() => setDismissed(report.moved.length)}>
              {t("youtube.placement.dismiss")}
            </ActionButton>
          )}
          {noLinks && (
            <ActionButton variant="quiet" size="sm" onClick={() => void withoutLinks()} disabled={busy}>
              {t("youtube.placement.withoutLinks.action")}
            </ActionButton>
          )}
          {(standing === "refused" || (standing === "waiting" && movable)) && (
            <ActionButton size="sm" onClick={() => void act(() => api.continueYoutubePlacement())} busy={busy}>
              {t("youtube.placement.continue")}
            </ActionButton>
          )}
        </div>
      </div>
      {listed.length > 0 && (
        <ul className="divide-y divide-border rounded-sm border border-border bg-surface">
          {listed.map((entry) => (
            <li key={entry.playlistId} className="flex flex-wrap items-center justify-between gap-x-3 px-3 py-2">
              <div className="min-w-0 flex-1 basis-[240px]">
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
              </div>
              {/* A move that stopped has a record of its own: its playlist's banner is where it ends. */}
              {entry.state === "waiting" && entry.wait?.code !== "stopped" && standing !== "running" && (
                <ActionButton
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => void act(() => api.keepYoutubePlacement(entry.playlistId))}
                >
                  {t("youtube.placement.keep")}
                </ActionButton>
              )}
            </li>
          ))}
          {more > 0 && (
            <li className="px-3 py-2 text-xs leading-5 text-muted">{t("youtube.placement.more", { count: more })}</li>
          )}
        </ul>
      )}
    </section>
  );
}
