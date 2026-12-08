import { Link } from "react-router-dom";
import { useTranslation } from "../../i18n";
import type { Task } from "../../types";

/** Tasks a picker can offer: a restored task has no language, so picking it can only fail. */
export function pickableTasks(tasks: Task[]): Task[] {
  return tasks.filter((task) => !task.restored);
}

/** Names the restored tasks a picker leaves out and links to Languages, where an edit gives them a language. */
export function RestoredTasksNote({ tasks }: { tasks: Task[] }) {
  const { t } = useTranslation();
  const restored = tasks.filter((task) => task.restored);
  if (restored.length === 0) return null;
  return (
    <p className="text-xs leading-5 text-muted">
      {t("translation_languages.restoredNotOffered", {
        count: restored.length,
        tasks: restored.map((task) => task.target_lang).join(", "),
      })}{" "}
      <Link to="/settings/languages" className="text-accent underline-offset-2 hover:underline">
        {t("translation_languages.editRestored")}
      </Link>
    </p>
  );
}
