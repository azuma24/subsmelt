import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useTranslation } from "../../i18n";
import * as api from "../../api";
import { useMutationWithInvalidation } from "../../hooks";
import { getErrorMessage } from "../../lib";
import { languageName } from "../../lib/language-name";
import { Icon } from "../../ui/Icon";
import { Select } from "../../ui/Field";
import { useToast } from "../../ui/Toast";
import { COMMON_LANGS } from "../whisper/whisper-shared";
import type { AgainBlocker, TranscriptOnDisk } from "../../../shared/transcribe-again";
import { AgainFiles } from "./AgainFiles";
import { confirmedList, initialTicks, startBlocked } from "./transcribe-again";
import { isManualTranscriptionBusy, type ManualTranscriptionProgress } from "./transcription-progress";
import { stageText, stageTone } from "./task-status";

const BUTTON =
  "inline-flex min-h-touch items-center justify-center gap-2 rounded-sm px-4 text-sm font-medium transition-colors duration-fast disabled:cursor-not-allowed disabled:opacity-45";
const SECONDARY =
  "inline-flex min-h-touch items-center justify-center gap-2 rounded-sm border border-border bg-surface px-3 text-sm font-medium text-text transition-colors duration-fast hover:bg-surface-raised disabled:cursor-not-allowed disabled:opacity-45";
const DANGER =
  "inline-flex min-h-touch items-center justify-center gap-2 rounded-sm border border-danger-line bg-surface px-3 text-sm font-medium text-danger transition-colors duration-fast hover:bg-danger-soft";

const baseName = (file: string) => file.split(/[\\/]/).pop() ?? file;

export interface TranscribeAgainActionProps {
  video: string;
  transcript: TranscriptOnDisk;
  progress: ManualTranscriptionProgress | undefined;
  onStop: () => void;
}

export function TranscribeAgainAction({ video, transcript, progress, onStop }: TranscribeAgainActionProps) {
  const { t } = useTranslation();
  if (!isManualTranscriptionBusy(progress) || !progress) {
    return <TranscribeAgainButton video={video} transcript={transcript} />;
  }
  return (
    <div className="flex w-full flex-wrap items-center gap-2">
      <p role="status" className={`m-0 min-w-0 flex-1 text-sm ${stageTone(progress.stage)}`}>
        {stageText(progress, t)}
      </p>
      {progress.stage === "transcribing" && (
        <button type="button" onClick={onStop} className={DANGER}>
          {t("scan.transcription.cancel")}
        </button>
      )}
    </div>
  );
}

function TranscribeAgainButton({ video, transcript }: { video: string; transcript: TranscriptOnDisk }) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    dialogRef.current?.showModal();
    // React never writes the autofocus attribute, so the dialog would focus its close button first.
    dialogRef.current?.querySelector("select")?.focus();
  }, [open]);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={t("library.again.openOn", { name: transcript.name })}
        className={SECONDARY}
      >
        {t("library.again.open")}
      </button>
      <dialog
        ref={dialogRef}
        aria-labelledby={titleId}
        onClose={() => setOpen(false)}
        className="m-auto max-h-[calc(100dvh-32px)] w-[calc(100vw-32px)] max-w-160 rounded-md border border-border bg-surface p-0 text-text shadow-2"
      >
        {open && (
          <TranscribeAgainForm
            video={video}
            transcript={transcript}
            titleId={titleId}
            onDone={() => dialogRef.current?.close()}
          />
        )}
      </dialog>
    </>
  );
}

interface TranscribeAgainFormProps {
  video: string;
  transcript: TranscriptOnDisk;
  titleId: string;
  onDone: () => void;
}

export function TranscribeAgainForm({ video, transcript, titleId, onDone }: TranscribeAgainFormProps) {
  const { t, i18n } = useTranslation();
  const { addToast } = useToast();
  const languageId = useId();
  const [language, setLanguage] = useState("");
  const [ticked, setTicked] = useState<Set<string> | null>(null);
  const plan = useQuery({
    queryKey: ["transcribe-again-plan", video, transcript.path, language],
    queryFn: ({ signal }) => api.planTranscribeAgain({ video, transcript: transcript.path, language }, { signal }),
    placeholderData: keepPreviousData,
    retry: false,
  });
  const mutation = useMutationWithInvalidation(api.transcribeAgain);

  const ticks = ticked ?? (plan.data ? initialTicks(plan.data) : new Set<string>());
  const toggle = (file: string) => {
    const next = new Set(ticks);
    if (!next.delete(file)) next.add(file);
    setTicked(next);
  };
  const blocked = startBlocked(plan.data, ticks, language);
  const removing = plan.data ? plan.data.translations.filter((file) => ticks.has(file.path)).length : 0;
  const languageLabel = (code: string) =>
    code === "auto" ? t("settings.transcription.languageAuto") : languageName(code, i18n.language);
  const blockerText = (blocker: AgainBlocker) =>
    blocker.code === "transcription_active"
      ? t("library.again.blocked.transcription_active")
      : t(`library.again.blocked.${blocker.code}`, { name: blocker.name });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (blocked || !plan.data) return;
    mutation.mutate(
      { video, transcript: transcript.path, language, confirmed: confirmedList(plan.data, ticks) },
      {
        onSuccess: () => {
          onDone();
          addToast(t("library.again.started", { name: baseName(video) }), "info");
        },
        onError: (error) => {
          if (isPlanRefusal(error)) void plan.refetch();
        },
      },
    );
  };

  return (
    <form onSubmit={submit} className="flex max-h-[calc(100dvh-32px)] flex-col">
      <header className="flex items-start justify-between gap-4 border-b border-border px-6 pb-4 pt-6">
        <div className="min-w-0">
          <h1 id={titleId} className="m-0 text-lg font-semibold">
            {t("library.again.title")}
          </h1>
          <p className="m-0 mt-1 font-mono text-xs text-muted [overflow-wrap:anywhere]">{baseName(video)}</p>
        </div>
        <button
          type="button"
          onClick={onDone}
          aria-label={t("common.close")}
          className="inline-flex min-h-touch min-w-touch shrink-0 items-center justify-center rounded-sm text-muted hover:bg-surface-raised hover:text-text"
        >
          <Icon name="close" />
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-6 py-4">
        <p className="m-0 text-sm text-text [overflow-wrap:anywhere]">
          {transcript.language
            ? t("library.again.writtenAs", { name: transcript.name, language: languageLabel(transcript.language) })
            : t("library.again.writtenAsUnknown", { name: transcript.name })}
        </p>
        <Select
          id={languageId}
          label={t("library.again.language")}
          help={t("library.again.languageHelp")}
          value={language}
          onChange={setLanguage}
        >
          <option value="" disabled>
            {t("library.again.choose")}
          </option>
          {COMMON_LANGS.map((code) => (
            <option key={code} value={code}>
              {code === transcript.language
                ? t("library.again.current", { language: languageLabel(code) })
                : languageLabel(code)}
            </option>
          ))}
        </Select>
        <AgainFiles
          plan={plan.data}
          error={plan.error && !plan.data ? getErrorMessage(plan.error) : null}
          ticked={ticks}
          onToggle={toggle}
          onRetry={() => void plan.refetch()}
        />
        {plan.data?.blocker && (
          <p
            role="alert"
            className="m-0 rounded-sm border border-warning-line bg-warning-soft px-3 py-2 text-sm text-text"
          >
            {blockerText(plan.data.blocker)}
          </p>
        )}
        <p className="m-0 text-xs text-muted">{t("library.again.safety")}</p>
      </div>

      <footer className="flex flex-col gap-2 border-t border-border px-6 pb-6 pt-4">
        {mutation.error && (
          <p role="alert" className="m-0 text-xs text-danger">
            {isPlanRefusal(mutation.error) ? t("library.again.changed") : getErrorMessage(mutation.error)}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <button
            type="button"
            onClick={onDone}
            className={`${BUTTON} border border-border text-text hover:bg-surface-raised`}
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            disabled={blocked !== null || plan.isFetching || mutation.isPending}
            className={`${BUTTON} bg-accent text-accent-text hover:brightness-110`}
          >
            {mutation.isPending
              ? t("library.again.starting")
              : removing > 0
                ? t("library.again.submit", { count: removing })
                : t("library.again.submitTranscriptOnly")}
          </button>
        </div>
      </footer>
    </form>
  );
}

const PLAN_REFUSALS = new Set(["plan_changed", "transcription_active", "translation_active", "target_exists"]);

const isPlanRefusal = (error: unknown) => error instanceof api.ApiError && PLAN_REFUSALS.has(error.code ?? "");
