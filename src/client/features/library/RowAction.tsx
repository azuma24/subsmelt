import { useState } from "react";
import { useTranslation } from "../../i18n";
import * as api from "../../api";
import { getErrorMessage } from "../../lib";
import { useMutationWithInvalidation } from "../../hooks";
import { useToast } from "../../ui/Toast";
import { isManualTranscriptionBusy } from "./transcription-progress";
import type { UseManualTranscriptionResult } from "./useManualTranscription";
import type { FileRow } from "./file-rows";
import { languageState } from "./library-model";

type Transcription = Pick<UseManualTranscriptionResult, "transcriptionProgressByPath" | "handleTranscribe">;

interface TranslateTarget {
  srtPath: string;
  taskId: number;
  lang: string;
}

/** The one piece of work a row can start: a video's transcription, or its languages nobody queued. */
type RowWork = { kind: "transcribe"; videoPath: string } | { kind: "translate"; targets: TranslateTarget[] };

function rowWork({ item, languages }: FileRow, transcription: Transcription, transcriptionEnabled: boolean) {
  const videoPath = item.file.videoPath;
  if (item.kind === "video" && videoPath && item.file.subtitles.length === 0) {
    const underWay = isManualTranscriptionBusy(transcription.transcriptionProgressByPath[videoPath]);
    return transcriptionEnabled && !underWay ? ({ kind: "transcribe", videoPath } satisfies RowWork) : null;
  }
  // Each language translates from the subtitle its chip reads, as the file panel's Translate does.
  const targets = languages.flatMap(({ task, status }) => {
    const subtitle = item.file.subtitles.find((sub) => sub.tasks.includes(task));
    if (languageState(status) !== "missing" || !subtitle) return [];
    return [{ srtPath: subtitle.srtPath, taskId: task.taskId, lang: task.targetLang || task.langCode }];
  });
  return targets.length > 0 ? ({ kind: "translate", targets } satisfies RowWork) : null;
}

const TERTIARY =
  "inline-flex min-h-touch shrink-0 items-center rounded-sm px-3 text-sm font-medium text-accent transition-colors duration-fast hover:bg-accent-soft disabled:cursor-not-allowed disabled:opacity-45";

/**
 * The file panel's usual next step, on the row: Transcribe + Translate for a
 * video with no subtitle, Translate for languages nobody queued. Plain text,
 * so a list of them stays calm beside the page's one filled button.
 */
export function RowAction({
  row,
  transcription,
  transcriptionEnabled,
}: {
  row: FileRow;
  transcription: Transcription;
  transcriptionEnabled: boolean;
}) {
  const { t } = useTranslation();
  const { addToast } = useToast();
  const [starting, setStarting] = useState(false);
  const translate = useMutationWithInvalidation((targets: TranslateTarget[]) =>
    Promise.all(targets.map(({ srtPath, taskId }) => api.translateFile({ srtPath, taskId }))),
  );
  const work = rowWork(row, transcription, transcriptionEnabled);
  if (!work) return null;

  if (work.kind === "transcribe") {
    const label = t("scan.transcription.transcribeTranslate");
    const start = async () => {
      setStarting(true);
      try {
        await transcription.handleTranscribe(work.videoPath, "transcribe_and_translate");
      } finally {
        setStarting(false);
      }
    };
    return (
      <button
        type="button"
        disabled={starting}
        onClick={() => void start()}
        aria-label={t("library.row.actionOn", { action: label, name: row.item.name })}
        className={TERTIARY}
      >
        {label}
      </button>
    );
  }

  const label = t("scan.translateFile.submit");
  const queue = async () => {
    try {
      const results = await translate.mutateAsync(work.targets);
      if (work.targets.length > 1) {
        addToast(t("library.row.translateQueued", { count: work.targets.length }), "success");
        return;
      }
      const [{ created }] = results;
      addToast(
        t(created ? "scan.translateFile.queued" : "scan.translateFile.alreadyQueued", { lang: work.targets[0].lang }),
        created ? "success" : "info",
      );
    } catch (e) {
      addToast(getErrorMessage(e), "error");
    }
  };
  return (
    <button
      type="button"
      disabled={translate.isPending}
      onClick={() => void queue()}
      aria-label={t("library.row.actionOn", { action: label, name: row.item.name })}
      className={TERTIARY}
    >
      {label}
    </button>
  );
}
