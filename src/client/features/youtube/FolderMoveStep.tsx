import { useState } from "react";
import * as api from "../../api";
import { useTranslation } from "../../i18n";
import { getErrorMessage } from "../../lib";
import { Icon } from "../../ui/Icon";
import type { YoutubeFolderMovePlan } from "../../types";
import { failureText, refusalText, sharedWithText } from "./folder-move-text";
import { useFolderMoveProgress } from "./useFolderMoveProgress";

export function useFolderMove(playlistId: string | null) {
  const { t } = useTranslation();
  const [plan, setPlan] = useState<YoutubeFolderMovePlan | null>(null);
  const [name, setName] = useState("");
  const [refusal, setRefusal] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  const reported = useFolderMoveProgress(playlistId);

  /** Asks what the move would do: true when it can go ahead, so the confirm step shows. */
  const review = async (folder: string): Promise<boolean> => {
    if (!playlistId) return false;
    setRefusal(null);
    try {
      const next = await api.previewYoutubeFolderMove(playlistId, folder);
      if (next.refusal) {
        setRefusal(refusalText(t, next.refusal));
        return false;
      }
      setPlan(next);
      setName(folder);
      return true;
    } catch (failure) {
      setRefusal(getErrorMessage(failure));
      return false;
    }
  };

  const run = async (): Promise<boolean> => {
    if (!playlistId || !plan) return false;
    setMoving(true);
    setError(null);
    try {
      const result = await api.moveYoutubeFolder(playlistId, name);
      if (result.ok) return true;
      if (result.failure) setError(failureText(t, result.failure));
      else setError(result.plan?.refusal ? refusalText(t, result.plan.refusal) : result.error);
      return false;
    } catch (failure) {
      setError(getErrorMessage(failure));
      return false;
    } finally {
      setMoving(false);
    }
  };

  const back = () => {
    setPlan(null);
    setError(null);
  };

  const progress = moving ? reported : null;
  return { plan, refusal, error, moving, progress, review, run, back, clearRefusal: () => setRefusal(null) };
}

interface FolderMoveStepProps {
  plan: YoutubeFolderMovePlan;
  folderRoot: string;
  error: string | null;
}

function PathRow({ label, from, to }: { label: string; from: string; to: string }) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1">
      <h4 className="text-xs font-medium text-muted">{label}</h4>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm leading-6">
        <dt className="text-muted">{t("youtube.folderMove.from")}</dt>
        <dd className="min-w-0 font-mono text-xs leading-6 text-text [overflow-wrap:anywhere]">{from}</dd>
        <dt className="text-muted">{t("youtube.folderMove.to")}</dt>
        <dd className="min-w-0 font-mono text-xs leading-6 font-medium text-text [overflow-wrap:anywhere]">{to}</dd>
      </dl>
    </div>
  );
}

export function FolderMoveStep({ plan, folderRoot, error }: FolderMoveStepProps) {
  const { t } = useTranslation();
  const files = t("youtube.folderMove.files", { count: plan.media.files });
  const notes = t("youtube.folderMove.notes", { count: plan.notes?.files ?? 0 });
  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <p className="text-base font-semibold text-text">{t("youtube.folderMove.title")}</p>
        <p className="text-sm leading-6 text-text">{t("youtube.folderMove.summary", { files, notes })}</p>
      </div>
      <div className="space-y-4 rounded-md border border-border bg-surface-raised p-4">
        <PathRow
          label={t("youtube.folderMove.downloads")}
          from={`${folderRoot}/${plan.folder.from}`}
          to={`${folderRoot}/${plan.folder.to}`}
        />
        {plan.notes && (
          <PathRow label={t("youtube.folderMove.notesFolder")} from={plan.notes.from} to={plan.notes.to} />
        )}
      </div>
      {plan.mode === "split" && (
        <p className="text-sm leading-6 text-text">
          {t("youtube.folderMove.split", {
            titles: sharedWithText(t, plan.sharedWith),
            folder: plan.folder.from,
          })}
        </p>
      )}
      <p className="text-xs leading-5 text-muted">{t("youtube.folderMove.mirror")}</p>
      {error && (
        <p role="alert" className="flex items-start gap-1 text-sm leading-6 text-danger">
          <Icon name="error" className="mt-1" />
          {error}
        </p>
      )}
    </div>
  );
}
