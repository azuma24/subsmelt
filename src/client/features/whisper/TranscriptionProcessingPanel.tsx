import { transcriptionWorkDownloadUrl, type TranscriptionWork } from "../../api";
import { useTranslation } from "../../i18n";
import { EXTERNAL_SERVICE_NAMES } from "./whisper-shared";
import { formatBytes } from "../convert/download-outputs";

export function TranscriptionProcessingPanel({ work }: { work: TranscriptionWork[] }) {
  const { t } = useTranslation();
  const items = work
    .filter((item) => item.noteReady || Object.keys(item.timingsMs ?? {}).length)
    .slice(-10)
    .reverse();
  if (!items.length) return null;

  return (
    <section className="space-y-2 rounded-md border border-border bg-surface-raised p-3">
      <h2 className="text-sm font-semibold text-text">{t("processing.recentWork")}</h2>
      {items.map((item) => {
        const input = item.input.split(/[/\\]/).filter(Boolean).at(-1) ?? item.input;
        const effective = item.plan?.effective;
        const provider = item.provider ?? item.plan?.provider;
        const showDevice = (provider ?? "whisper") === "whisper" && provider === item.plan?.provider;
        return (
          <details key={item.id} className="space-y-2 rounded border border-border px-3 py-2">
            <summary className="cursor-pointer break-words text-sm font-medium text-text" title={item.input}>
              {input}
            </summary>
            {effective && (
              <p className="break-words text-xs text-muted">
                {[
                  (provider && EXTERNAL_SERVICE_NAMES[provider]) ?? t("settings.transcription.subsmeltBackend"),
                  item.model ?? (provider === "scribecrate" ? undefined : effective.model),
                  effective.language,
                  effective.output_format.toUpperCase(),
                  showDevice && effective.device,
                  showDevice && effective.compute_type,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            )}
            {item.status === "failed" && item.error && (
              <p role="alert" className="text-sm text-danger">
                {item.error}
              </p>
            )}
            {item.noteReady && (
              <a href={transcriptionWorkDownloadUrl(item.id, true)} className="block text-sm text-accent underline">
                {t("processing.downloadNote")}
              </a>
            )}
            {item.uploadedBytes !== undefined && (
              <p className="text-xs text-muted">
                {t(item.audioOnlyUploaded ? "processing.audioUploadSummary" : "processing.uploadSummary", {
                  size: formatBytes(item.uploadedBytes),
                })}
              </p>
            )}
            {item.checkpointHit && <p className="text-xs text-muted">{t("processing.checkpointHit")}</p>}
            {!!Object.keys(item.timingsMs ?? {}).length && (
              <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
                {Object.entries(item.timingsMs ?? {}).map(([phase, elapsed]) => (
                  <div className="flex items-baseline gap-1" key={phase}>
                    <dt>{t(`processing.phases.${phase}`)}</dt>
                    <dd className="font-mono tabular-nums">{t("processing.milliseconds", { elapsed })}</dd>
                  </div>
                ))}
              </dl>
            )}
          </details>
        );
      })}
    </section>
  );
}
