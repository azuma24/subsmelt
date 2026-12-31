import type { LiveTranscriptionSegment } from "../../../shared/transcription";
import { useTranslation } from "../../i18n";
import { formatTimecode } from "../../lib";

export function LiveTranscript({ segment, name }: { segment: LiveTranscriptionSegment; name?: string }) {
  const { t } = useTranslation();
  return (
    <div className="min-w-0 space-y-1 rounded-sm border border-border bg-surface px-3 py-2">
      <div className="flex items-baseline gap-2 text-xs text-muted">
        <span className="shrink-0 font-medium">{t("whisper.liveTranscript")}</span>
        <span className="shrink-0 font-mono tabular-nums">{formatTimecode(segment.start * 1000)}</span>
        {name && <bdi className="truncate">{name}</bdi>}
      </div>
      <p role="status" dir="auto" className="max-h-24 overflow-y-auto text-sm text-text [overflow-wrap:anywhere]">
        {segment.text}
      </p>
    </div>
  );
}
