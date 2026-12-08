import { useId, type Ref } from "react";
import { useTranslation } from "../../i18n";
import { FORM_CONTROL_CLS, FORM_LABEL_CLS } from "../../ui/form-classes";
import { Icon } from "../../ui/Icon";

interface PlaylistNameFieldsProps {
  name: string;
  onName: (name: string) => void;
  youtubeTitle: string;
  folderPrefix: string;
  folder: string;
  onFolder: (folder: string) => void;
  folderHint: string;
  folderError: string | null;
  folderRef?: Ref<HTMLInputElement>;
}

const hintCls = "text-xs leading-5 text-faint";

export function PlaylistNameFields({
  name,
  onName,
  youtubeTitle,
  folderPrefix,
  folder,
  onFolder,
  folderHint,
  folderError,
  folderRef,
}: PlaylistNameFieldsProps) {
  const { t } = useTranslation();
  const nameId = useId();
  const folderId = useId();
  const renamed = name.trim() !== "" && name.trim() !== youtubeTitle;
  return (
    <div className="space-y-4">
      <div>
        <label htmlFor={nameId} className={FORM_LABEL_CLS}>
          {t("youtube.dialog.name")}
        </label>
        <input
          id={nameId}
          value={name}
          placeholder={youtubeTitle}
          onChange={(e) => onName(e.target.value)}
          aria-describedby={`${nameId}-hint`}
          className={`${FORM_CONTROL_CLS} min-h-touch w-full`}
        />
        <p id={`${nameId}-hint`} className={`mt-1 ${hintCls}`}>
          {renamed ? t("youtube.dialog.nameHintRenamed", { title: youtubeTitle }) : t("youtube.dialog.nameHint")}
        </p>
      </div>
      <div>
        <label htmlFor={folderId} className={FORM_LABEL_CLS}>
          {t("youtube.dialog.folder")}
        </label>
        <div className="flex items-center gap-2">
          <span
            className="min-w-0 max-w-[45%] shrink truncate font-mono text-xs text-faint"
            dir="rtl"
            title={folderPrefix}
          >
            <bdi>{folderPrefix}</bdi>
          </span>
          <span className="-ml-1 font-mono text-xs text-faint">/</span>
          <input
            id={folderId}
            ref={folderRef}
            value={folder}
            onChange={(e) => onFolder(e.target.value)}
            aria-invalid={folderError ? true : undefined}
            aria-describedby={folderError ? `${folderId}-hint ${folderId}-error` : `${folderId}-hint`}
            className={`${FORM_CONTROL_CLS} min-h-touch min-w-0 flex-1`}
          />
        </div>
        <p id={`${folderId}-hint`} className={`mt-1 ${hintCls}`}>
          {folderHint}
        </p>
        {folderError && (
          <p
            id={`${folderId}-error`}
            role="alert"
            className="mt-1 flex items-center gap-1 text-xs leading-5 text-danger"
          >
            <Icon name="error" />
            {folderError}
          </p>
        )}
      </div>
    </div>
  );
}
