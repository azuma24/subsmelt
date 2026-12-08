import { useMemo, useState } from "react";
import { useTranslation } from "../../i18n";
import type { Task } from "../../types";
import { TargetLanguageField } from "../convert/TargetLanguageField";
import { resolveTargetLanguage, type LanguageResolution } from "../convert/resolve-language";
import { pickableTasks, RestoredTasksNote } from "../tasks/RestoredTasksNote";

export type TranslateChoice = { kind: "task"; task: Task } | { kind: "language"; resolution: LanguageResolution };

export function chosenLanguage(choice: TranslateChoice): { langCode: string; targetLang: string } | null {
  if (choice.kind === "task") return { langCode: choice.task.lang_code, targetLang: choice.task.target_lang };
  if (choice.resolution.status !== "resolved") return null;
  const { code, promptName } = choice.resolution.language;
  return { langCode: code, targetLang: promptName };
}

export function translationTarget(
  choice: TranslateChoice,
): { taskId: number } | { langCode: string; targetLang: string } | null {
  return choice.kind === "task" ? { taskId: choice.task.id } : chosenLanguage(choice);
}

export function useTranslateChoice() {
  const [pickedTask, setPickedTask] = useState<Task | null>(null);
  const [languageInput, setLanguageInput] = useState("");
  const resolution = useMemo(() => resolveTargetLanguage(languageInput), [languageInput]);
  const choice: TranslateChoice = pickedTask ? { kind: "task", task: pickedTask } : { kind: "language", resolution };
  return {
    pickedTask,
    languageInput,
    resolution,
    choice,
    pickTask: (task: Task | null) => {
      setPickedTask(task);
      setLanguageInput("");
    },
    typeLanguage: (value: string) => {
      setPickedTask(null);
      setLanguageInput(value);
    },
  };
}

export function TranslateTargetField({
  tasks,
  state,
}: {
  tasks: Task[];
  state: ReturnType<typeof useTranslateChoice>;
}) {
  const { t } = useTranslation();
  const offered = pickableTasks(tasks);
  return (
    <>
      {offered.length > 0 && (
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-muted">{t("scan.translateFile.yourTasks")}</span>
          <div className="flex flex-wrap gap-2">
            {offered.map((task) => {
              const active = state.pickedTask?.id === task.id;
              return (
                <button
                  key={task.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => state.pickTask(active ? null : task)}
                  className={`rounded-full border px-3 py-1 text-xs ${active ? "border-accent bg-accent-soft text-accent" : "border-border bg-surface text-text hover:border-accent-line"}`}
                >
                  {task.target_lang} · {task.lang_code}
                </button>
              );
            })}
          </div>
        </div>
      )}
      <RestoredTasksNote tasks={tasks} />
      <TargetLanguageField
        value={state.languageInput}
        onChange={state.typeLanguage}
        resolution={state.resolution}
        recents={[]}
        onPick={(entry) => state.typeLanguage(entry.code)}
      />
    </>
  );
}
