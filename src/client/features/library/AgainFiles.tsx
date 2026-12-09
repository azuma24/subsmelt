import { useId } from "react";
import { useTranslation } from "../../i18n";
import type { ReplacedFile, TranscribeAgainPlan } from "../../../shared/transcribe-again";
import { mustReplace, transcriptFate } from "./transcribe-again";

const HEADING = "m-0 text-xs font-semibold uppercase tracking-wide text-muted";
const LIST = "m-0 list-none divide-y divide-border rounded-md border border-border p-0";
const SECONDARY =
  "inline-flex min-h-touch items-center justify-center rounded-sm border border-border bg-surface px-3 text-sm font-medium text-text transition-colors duration-fast hover:bg-surface-raised";
const SKELETON_ROWS = 2;

interface FileRowProps {
  file: ReplacedFile;
  ticked: boolean;
  locked?: boolean;
  note: string;
  onToggle: () => void;
}

function FileRow({ file, ticked, locked = false, note, onToggle }: FileRowProps) {
  const { t } = useTranslation();
  const noteId = useId();
  return (
    <li>
      <label className={`flex min-h-touch items-start gap-3 px-3 py-2 ${locked ? "" : "cursor-pointer"}`}>
        <input
          type="checkbox"
          checked={ticked}
          disabled={locked}
          onChange={onToggle}
          aria-describedby={noteId}
          className="mt-1 h-4 w-4 shrink-0 accent-accent"
        />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-mono text-xs leading-5 text-text [overflow-wrap:anywhere]">{file.name}</span>
            {file.editedSince && (
              <span className="inline-flex h-5 items-center rounded-full border border-warning-line bg-warning-soft px-2 text-xs text-warning">
                {t("library.again.editedSince")}
              </span>
            )}
          </span>
          <span id={noteId} className="text-xs text-muted">
            {note}
          </span>
        </span>
      </label>
    </li>
  );
}

interface AgainFilesProps {
  plan: TranscribeAgainPlan | undefined;
  error: string | null;
  ticked: ReadonlySet<string>;
  onToggle: (path: string) => void;
  onRetry: () => void;
}

export function AgainFiles({ plan, error, ticked, onToggle, onRetry }: AgainFilesProps) {
  const { t } = useTranslation();
  if (error) {
    return (
      <div
        role="alert"
        className="flex flex-col items-start gap-2 rounded-md border border-danger-line bg-danger-soft p-3"
      >
        <p className="m-0 text-sm text-text">{t("library.again.loadFailed", { message: error })}</p>
        <button type="button" onClick={onRetry} className={SECONDARY}>
          {t("errors.retry")}
        </button>
      </div>
    );
  }
  if (!plan) return <FilesSkeleton />;
  const { transcript, translations } = plan;
  const transcriptNote = transcript.editedSince
    ? `${t("library.again.editedTranscript")} ${transcriptFate(plan, t)}`
    : transcriptFate(plan, t);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <h3 className={HEADING}>{t("library.again.transcript")}</h3>
        <ul className={LIST}>
          <FileRow
            file={transcript}
            ticked={ticked.has(transcript.path)}
            locked={!transcript.editedSince}
            note={transcriptNote}
            onToggle={() => onToggle(transcript.path)}
          />
        </ul>
      </div>
      <div className="flex flex-col gap-2">
        <h3 className={HEADING}>{t("library.again.translations")}</h3>
        {translations.length === 0 ? (
          <p className="m-0 text-sm text-muted">{t("library.again.noTranslations")}</p>
        ) : (
          <ul className={LIST}>
            {translations.map((file) => {
              const removed = ticked.has(file.path);
              const language = t("library.again.translationTo", { language: file.targetLang });
              const overwritten = mustReplace(plan).includes(file);
              const note = overwritten
                ? `${language} · ${file.editedSince ? `${t("library.again.editedTranscript")} ` : ""}${t("library.again.transcriptOverwritten")}`
                : `${language} · ${removed ? t("library.again.removed") : t("library.again.kept")}${file.editedSince ? `. ${t("library.again.editedTranslation")}` : ""}`;
              return (
                <FileRow
                  key={file.path}
                  file={file}
                  ticked={removed}
                  locked={overwritten && !file.editedSince}
                  note={note}
                  onToggle={() => onToggle(file.path)}
                />
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

function FilesSkeleton() {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-2">
      <p role="status" className="sr-only">
        {t("errors.loading")}
      </p>
      <ul aria-hidden="true" className={LIST}>
        {Array.from({ length: SKELETON_ROWS }, (_, i) => (
          <li key={i} className="flex min-h-touch items-start gap-3 px-3 py-2">
            <span className="mt-1 h-4 w-4 shrink-0 rounded-sm bg-surface-highlight" />
            <span className="flex flex-1 flex-col gap-2">
              <span className="h-4 w-2/3 rounded-sm bg-surface-highlight" />
              <span className="h-3 w-1/3 rounded-sm bg-surface-raised" />
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
