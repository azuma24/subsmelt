import { useId } from "react";
import type { SubtitleIntakeDecision } from "../../../shared/subtitle-intake";
import { type TFunction, useTranslation } from "../../i18n";
import { languageName } from "../../lib/language-name";
import type { ScannedFile } from "../../types";
import { ModalShell } from "../../ui/ModalShell";
import { Icon } from "../../ui/Icon";
import { ScanWarning } from "./ScanWarning";
import { relativeFolder } from "./library-model";

export interface ScanFolderCount {
  /** Path under the media folder; "" is the media folder itself. */
  name: string;
  count: number;
}

export interface ScanPlan {
  files: ScannedFile[];
  newJobs: number;
  topFolders: ScanFolderCount[];
  /** Videos whose subtitle tracks only the scan itself will read. */
  uncheckedVideos?: number;
  complete?: boolean;
  errors?: { path: string; message: string }[];
}

const TOP_FOLDER_LIMIT = 3;

const targeted = (file: ScannedFile) => file.subtitles.filter((subtitle) => subtitle.tasks.length > 0);
const untargeted = (file: ScannedFile) => file.subtitles.filter((subtitle) => subtitle.tasks.length === 0);

/**
 * Source subtitles a translation target applies to: the population "will be
 * queued" refers to. The server's totalSubtitles also counts translated
 * outputs on disk and subtitles no target applies to.
 */
export function countScanSubtitles(files: ScannedFile[]): number {
  return files.reduce((total, file) => total + targeted(file).length, 0);
}

/** Source subtitles no translation target applies to. */
export function countUntargetedSubtitles(files: ScannedFile[]): number {
  return files.reduce((total, file) => total + untargeted(file).length, 0);
}

/** Subtitle count per parent folder, largest first; the same population as countScanSubtitles. */
export function summarizeScanFolders(files: ScannedFile[], mediaDir: string): ScanFolderCount[] {
  const counts = new Map<string, number>();
  for (const file of files) {
    for (const subtitle of targeted(file)) {
      const folder = relativeFolder(subtitle.srtPath, mediaDir);
      counts.set(folder, (counts.get(folder) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, TOP_FOLDER_LIMIT);
}

interface ScanConfirmModalProps {
  scanPlan: ScanPlan;
  onClose: () => void;
  onConfirm: () => void;
  t: TFunction;
}

const SECONDARY_BUTTON = "rounded-sm border border-border bg-surface-raised px-3 py-2 text-sm text-muted sm:col-span-1";
const PRIMARY_BUTTON = "rounded-sm bg-accent px-3 py-2 text-sm font-medium text-accent-text sm:col-span-1";

export function ScanConfirmModal({ scanPlan, onClose, onConfirm, t }: ScanConfirmModalProps) {
  const { i18n } = useTranslation();
  const intakeLabel = ({ action, file, track, language, fallbackLanguage }: SubtitleIntakeDecision) =>
    fallbackLanguage
      ? t(`dashboard.scanConfirm.intake.fallback.${action}`, {
          file,
          track,
          language: languageName(language, i18n.language),
          used:
            fallbackLanguage === "und"
              ? t("dashboard.scanConfirm.intake.fallback.unlabelled")
              : languageName(fallbackLanguage, i18n.language),
        })
      : t(`dashboard.scanConfirm.intake.${action}`, { file, track });
  const intake = scanPlan.files.filter((file) => file.intake);
  const inside = scanPlan.files.filter((file) => file.tracks);
  const unchecked = scanPlan.uncheckedVideos ?? 0;
  const willRunIntake =
    inside.some(({ tracks }) => tracks?.extract.length) ||
    intake.some(
      ({ intake: choice }) =>
        choice?.action === "embedded" ||
        choice?.action === "transcribe" ||
        choice?.action === "transcribe_and_translate",
    );
  const nothingNew = scanPlan.newJobs === 0 && !willRunIntake && unchecked === 0;
  const subtitles = countScanSubtitles(scanPlan.files);
  const untargetedSubtitles = countUntargetedSubtitles(scanPlan.files);
  const noTargetApplies = subtitles === 0 && untargetedSubtitles > 0;
  const folders = scanPlan.topFolders.map((folder) =>
    t("dashboard.scanConfirm.folderCount", {
      name: folder.name === "" ? t("library.folder.root") : folder.name,
      count: folder.count,
    }),
  );
  const titleId = useId();
  return (
    <ModalShell
      labelledBy={titleId}
      onClose={onClose}
      overlayClassName="fixed inset-0 z-50 overflow-y-auto bg-scrim p-4"
      panelClassName="mx-auto mt-16 w-full max-w-xl rounded-md border border-border bg-surface p-6"
    >
      <div className="flex items-start justify-between gap-3">
        <h3 id={titleId} className="pt-2 text-base font-semibold text-text">
          {t("dashboard.scanConfirm.title")}
        </h3>
        <button
          type="button"
          onClick={onClose}
          className="inline-flex min-h-touch min-w-touch shrink-0 items-center justify-center rounded-sm text-muted hover:bg-surface-raised hover:text-text"
          aria-label={t("common.close")}
          title={t("common.close")}
        >
          <Icon name="close" size={20} />
        </button>
      </div>
      <p className="mt-2 text-sm text-muted">
        {scanPlan.complete === false
          ? t("dashboard.scanPartialSummary", { subtitles, jobs: scanPlan.newJobs })
          : willRunIntake
            ? t("dashboard.scanConfirm.intake.summary", { jobs: scanPlan.newJobs })
            : noTargetApplies
              ? t("dashboard.scanConfirm.summaryNoTarget", { subtitles: untargetedSubtitles })
              : nothingNew
                ? t("dashboard.scanConfirm.summaryNothingNew", { subtitles })
                : t("dashboard.scanConfirm.summary", { subtitles, jobs: scanPlan.newJobs })}
      </p>
      {scanPlan.complete === false && <ScanWarning errors={scanPlan.errors ?? []} t={t} />}
      <div className="mt-3 rounded-sm border border-border bg-surface-raised p-3">
        <div className="text-xs text-faint">{t("dashboard.scanConfirm.topFolders")}</div>
        <div className="mt-1 text-sm text-text">
          {folders.length > 0 ? folders.join(", ") : t("dashboard.scanConfirm.none")}
        </div>
      </div>
      {unchecked > 0 && (
        <p className="mt-3 text-sm text-muted">{t("dashboard.scanConfirm.intake.unchecked", { count: unchecked })}</p>
      )}
      {intake.length + inside.length > 0 && (
        <section className="mt-3 rounded-sm border border-border">
          <h4 className="border-b border-border px-3 py-2 text-sm font-medium text-text">
            {t("dashboard.scanConfirm.intake.title")}
          </h4>
          <ul className="max-h-48 divide-y divide-border overflow-y-auto">
            {intake.map(
              ({ videoPath, videoName, intake: choice }) =>
                choice && (
                  <li key={videoPath} className="px-3 py-2 text-xs">
                    <bdi className="block break-words font-medium text-text" title={videoPath ?? undefined}>
                      {videoName}
                    </bdi>
                    <span className="text-muted">{intakeLabel(choice)}</span>
                  </li>
                ),
            )}
            {inside.map(
              ({ videoPath, videoName, tracks }) =>
                tracks && (
                  <li key={`inside:${videoPath}`} className="px-3 py-2 text-xs">
                    <bdi className="block break-words font-medium text-text" title={videoPath ?? undefined}>
                      {videoName}
                    </bdi>
                    {tracks.extract.length > 0 && (
                      <span className="block text-muted [overflow-wrap:anywhere]">
                        {t("dashboard.scanConfirm.intake.extract", { files: tracks.extract.join(", ") })}
                      </span>
                    )}
                    {tracks.source && (
                      <span className="block text-muted [overflow-wrap:anywhere]">
                        {t("dashboard.scanConfirm.intake.source", { file: tracks.source.file })}
                      </span>
                    )}
                  </li>
                ),
            )}
          </ul>
        </section>
      )}
      {/* With nothing to queue, closing is the primary action; a scan still
          refreshes the scan-results tab, so it stays reachable as secondary. */}
      <div className="mt-6 grid grid-cols-1 gap-2 sm:grid-cols-2 sm:gap-3">
        {nothingNew ? (
          <>
            <button type="button" onClick={onConfirm} className={SECONDARY_BUTTON}>
              {t("dashboard.scanConfirm.scanAnyway")}
            </button>
            <button type="button" onClick={onClose} className={PRIMARY_BUTTON}>
              {t("common.close")}
            </button>
          </>
        ) : (
          <>
            <button type="button" onClick={onClose} className={SECONDARY_BUTTON}>
              {t("common.cancel")}
            </button>
            <button type="button" onClick={onConfirm} className={PRIMARY_BUTTON}>
              {t("dashboard.scanConfirm.proceed")}
            </button>
          </>
        )}
      </div>
    </ModalShell>
  );
}
