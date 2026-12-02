import type { FormEvent } from "react";
import { useTranslation } from "../../i18n";
import * as api from "../../api";
import type { TranslateFileRequest } from "../../api";
import type { TaskStatus } from "../../types";
import { useMutationWithInvalidation, useTasksQuery } from "../../hooks";
import { useToast } from "../../ui/Toast";
import { getErrorMessage } from "../../lib";
import {
  chosenLanguage,
  translationTarget,
  TranslateTargetField,
  useTranslateChoice,
  type TranslateChoice,
} from "./TranslateTarget";

export type { TranslateChoice };

/** The request for a choice, or null while a typed language is ambiguous or unknown. */
export function translateFileRequest(srtPath: string, choice: TranslateChoice): TranslateFileRequest | null {
  const target = translationTarget(choice);
  return target && { srtPath, ...target };
}

interface TranslateFileFormProps {
  srtPath: string;
  /** Tasks already shown on this subtitle; they are not offered again. */
  existingTasks: TaskStatus[];
  onQueued: (task: TaskStatus) => void;
  onCancel: () => void;
}

const buttonBase =
  "inline-flex min-h-touch items-center justify-center rounded-sm px-4 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45";

export function TranslateFileForm({ srtPath, existingTasks, onQueued, onCancel }: TranslateFileFormProps) {
  const { t } = useTranslation();
  const { addToast } = useToast();
  const { data: tasks = [] } = useTasksQuery();
  const target = useTranslateChoice();
  const mutation = useMutationWithInvalidation(api.translateFile);

  const shownTaskIds = new Set(existingTasks.map((task) => task.taskId));
  const quickPicks = tasks.filter((task) => !shownTaskIds.has(task.id));
  const request = translateFileRequest(srtPath, target.choice);
  const language = chosenLanguage(target.choice);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!request || !language) return;
    try {
      const result = await mutation.mutateAsync(request);
      onQueued({
        taskId: result.taskId,
        ...language,
        outputName: "",
        outputPath: "",
        status: "pending",
        jobId: result.jobId,
        translatedTitle: null,
        outputExists: false,
      });
      addToast(
        t(result.created ? "scan.translateFile.queued" : "scan.translateFile.alreadyQueued", {
          lang: language.targetLang,
        }),
        result.created ? "success" : "info",
      );
    } catch {
      // The mutation keeps the error; it renders below the form.
    }
  };

  return (
    <form onSubmit={submit} className="mt-3 flex flex-col gap-3 rounded-md border border-border bg-surface-raised p-3">
      <TranslateTargetField tasks={quickPicks} state={target} />
      {mutation.error && (
        <p role="alert" className="text-xs text-danger">
          {getErrorMessage(mutation.error)}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <button type="button" onClick={onCancel} className={`${buttonBase} text-muted hover:text-text`}>
          {t("common.cancel")}
        </button>
        <button
          type="submit"
          disabled={!request || mutation.isPending}
          className={`${buttonBase} bg-accent text-accent-text hover:brightness-110`}
        >
          {mutation.isPending ? t("scan.translateFile.submitting") : t("scan.translateFile.submit")}
        </button>
      </div>
    </form>
  );
}
