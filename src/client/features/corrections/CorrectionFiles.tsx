import { useRef, useState } from "react";
import type { CorrectionRuleSet } from "../../../shared/corrections";
import { useTranslation } from "../../i18n";
import { useConfirm } from "../../ui/ConfirmModal";
import { ActionButton } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";
import { triggerDownload } from "../convert/download-outputs";
import { correctionFile, readCorrectionFile } from "./correction-file";
import { issueText } from "./issues";

const MAX_FILE_MB = 25;

export function CorrectionFiles({
  lists,
  disabled,
  onImport,
}: {
  lists: CorrectionRuleSet[];
  disabled: boolean;
  onImport: (additions: CorrectionRuleSet[]) => void;
}) {
  const { t } = useTranslation();
  const { confirm } = useConfirm();
  const { addToast } = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const latest = useRef(lists);
  latest.current = lists;

  const download = () => {
    const file = new Blob([correctionFile(lists)], { type: "application/json;charset=utf-8" });
    triggerDownload(file, "subsmelt-corrections.json");
  };

  const upload = async (file: File) => {
    if (file.size > MAX_FILE_MB * 1024 * 1024)
      return addToast(t("settings.corrections.importTooLarge", { limit: MAX_FILE_MB }), "error");
    setBusy(true);
    try {
      const text = await file.text();
      if (!input.current) return;
      const result = readCorrectionFile(text, lists);
      if ("error" in result)
        return addToast(
          t(`settings.corrections.${result.error}`),
          result.error === "importDuplicate" ? "info" : "error",
        );
      if ("issue" in result) return addToast(issueText(result.issue, t), "error");

      const { additions } = result;
      const summary = t("settings.corrections.importMessage", {
        lists: additions.length,
        rules: additions.reduce((sum, list) => sum + list.rules.length, 0),
      });
      const folders = additions.map((list) => {
        const paths = list.paths.map((folder) => folder || t("settings.corrections.wholeLibrary"));
        return `${list.name || t("settings.corrections.untitled")} → ${paths.join(", ")}`;
      });
      const ok = await confirm({
        title: t("settings.corrections.importTitle"),
        message: [summary, "", ...folders].join("\n"),
        confirmLabel: t("settings.corrections.importJson"),
      });
      if (!ok || !input.current) return;
      if (latest.current !== lists) return addToast(t("settings.corrections.importChanged"), "error");
      onImport(additions);
    } catch {
      addToast(t("settings.corrections.importInvalid"), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap gap-2">
      <input
        ref={input}
        type="file"
        accept=".json,application/json"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file && !disabled && !busy) void upload(file);
        }}
      />
      <ActionButton variant="ghost" size="sm" disabled={disabled} busy={busy} onClick={() => input.current?.click()}>
        {t("settings.corrections.importJson")}
      </ActionButton>
      <ActionButton variant="ghost" size="sm" disabled={disabled || !lists.length} onClick={download}>
        {t("settings.corrections.exportJson")}
      </ActionButton>
    </div>
  );
}
