import { Fragment, type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  EXTRACTION_CHOICES,
  type ExtractionChoice,
  type ExtractionPreview,
  type ExtractionRequest,
  parseLanguageList,
} from "../../../shared/embedded-subtitles";
import { FOLDER_SCOPES, type FolderScope } from "../../../shared/translation-batches";
import * as api from "../../api";
import { useMutationWithInvalidation, useSettingsQuery } from "../../hooks";
import { useTranslation } from "../../i18n";
import { getErrorMessage } from "../../lib";
import { languageName } from "../../lib/language-name";
import { ActionButton } from "../../ui/primitives";
import { Icon } from "../../ui/Icon";
import { useToast } from "../../ui/Toast";

const PREVIEW_STALE_MS = 30_000;

/** What the dialog extracts from: a folder, or the videos picked in the list. */
export type ExtractionTarget = { folder: string } | { videos: string[] };

interface ExtractSubtitlesDialogProps {
  target: ExtractionTarget;
  onClose: () => void;
  onStarted?: () => void;
}

/** Copies subtitle tracks out of many videos at once, after showing what that would write. */
export function ExtractSubtitlesDialog({ target, onClose, onStarted }: ExtractSubtitlesDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);
  const close = () => dialogRef.current?.close();
  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onClose={onClose}
      className="m-auto max-h-[calc(100dvh-32px)] w-[calc(100vw-32px)] max-w-160 rounded-md border border-border bg-surface p-0 text-text shadow-2"
    >
      <ExtractForm
        target={target}
        titleId={titleId}
        onClose={close}
        onStarted={() => {
          close();
          onStarted?.();
        }}
      />
    </dialog>
  );
}

function ExtractForm({
  target,
  titleId,
  onClose,
  onStarted,
}: {
  target: ExtractionTarget;
  titleId: string;
  onClose: () => void;
  onStarted: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { addToast } = useToast();
  const [choice, setChoice] = useState<ExtractionChoice>("needed");
  const [scope, setScope] = useState<FolderScope>("subfolders");
  const settings = useSettingsQuery().data as Record<string, unknown> | undefined;
  const languages = parseLanguageList(String(settings?.embedded_languages ?? ""));
  const request: ExtractionRequest = "folder" in target ? { choice, scope, ...target } : { choice, ...target };
  const preview = useQuery({
    queryKey: ["extraction-preview", request, languages],
    queryFn: ({ signal }) => api.previewExtraction(request, { signal }),
    staleTime: PREVIEW_STALE_MS,
    retry: false,
  });
  const start = useMutationWithInvalidation(api.startExtraction);
  const files = preview.data?.extract.files ?? 0;
  const format = (n: number) => n.toLocaleString(i18n.language);
  const place =
    "videos" in target
      ? t("library.extract.videos", { count: target.videos.length, n: format(target.videos.length) })
      : target.folder || t("library.folders.all");

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (files === 0 || preview.isFetching || start.isPending) return;
    start.mutate(request, {
      onSuccess: (queued) => {
        addToast(t("library.extract.started", { count: queued.files, n: format(queued.files) }), "success");
        onStarted();
      },
    });
  };

  return (
    <form onSubmit={submit} className="flex max-h-[calc(100dvh-32px)] flex-col">
      <header className="flex items-start justify-between gap-4 border-b border-border px-6 pb-4 pt-6">
        <div className="min-w-0">
          <h1 id={titleId} className="m-0 text-lg font-semibold">
            {t("library.extract.title")}
          </h1>
          <p className="m-0 mt-1 truncate text-xs text-muted">{place}</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
          className="inline-flex min-h-touch min-w-touch items-center justify-center rounded-sm text-muted hover:bg-surface-raised hover:text-text"
        >
          <Icon name="close" />
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-6 py-4">
        <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
          <legend className="mb-2 p-0 text-sm font-medium">{t("library.extract.which")}</legend>
          {EXTRACTION_CHOICES.map((option) => {
            const unset = option === "languages" && languages.length === 0;
            return (
              <Fragment key={option}>
                <Option
                  name="choice"
                  checked={choice === option}
                  disabled={unset}
                  onChange={() => setChoice(option)}
                  label={t(`library.extract.choice.${option}`)}
                >
                  {option !== "languages"
                    ? t(`library.extract.choiceHelp.${option}`)
                    : unset
                      ? t("library.extract.languagesUnset")
                      : languages.map((code) => languageName(code, i18n.language)).join(", ")}
                </Option>
                {unset && (
                  <Link
                    to="/settings?section=sources"
                    className="-mt-2 inline-flex min-h-touch items-center self-start pl-10 text-sm text-accent hover:underline"
                  >
                    {t("library.extract.openSettings")}
                  </Link>
                )}
              </Fragment>
            );
          })}
        </fieldset>
        {/* The whole library has no "this folder only". */}
        {"folder" in target && target.folder !== "" && (
          <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
            <legend className="mb-2 p-0 text-sm font-medium">{t("library.translateFolder.scope")}</legend>
            {FOLDER_SCOPES.map((option) => (
              <Option
                key={option}
                name="scope"
                checked={scope === option}
                onChange={() => setScope(option)}
                label={t(`library.translateFolder.scopes.${option}`)}
              />
            ))}
          </fieldset>
        )}
        <Preview
          preview={preview.data}
          loading={preview.isFetching}
          error={preview.error ? getErrorMessage(preview.error) : null}
          onRetry={() => void preview.refetch()}
        />
      </div>

      <footer className="flex flex-col gap-2 border-t border-border px-6 pb-6 pt-4">
        {start.error && (
          <p role="alert" className="m-0 text-sm text-danger">
            {getErrorMessage(start.error)}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <ActionButton variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </ActionButton>
          <button
            type="submit"
            disabled={files === 0 || preview.isFetching || start.isPending}
            className="inline-flex min-h-touch items-center justify-center rounded-sm bg-accent px-4 text-sm font-medium text-accent-text transition-colors duration-fast hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {files > 0 && !preview.isFetching
              ? t("library.extract.submit", { count: files, n: format(files) })
              : t("library.extract.submitNone")}
          </button>
        </div>
      </footer>
    </form>
  );
}

function Option({
  name,
  checked,
  disabled = false,
  onChange,
  label,
  children,
}: {
  name: string;
  checked: boolean;
  disabled?: boolean;
  onChange: () => void;
  label: string;
  children?: ReactNode;
}) {
  return (
    <label
      className={`flex min-h-touch items-start gap-3 rounded-md border p-3 ${checked ? "border-accent bg-accent-soft" : "border-border"} ${disabled ? "cursor-not-allowed" : "cursor-pointer"}`}
    >
      <input
        type="radio"
        name={name}
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        className="mt-1 h-4 w-4 shrink-0 accent-accent"
      />
      <span className="flex min-w-0 flex-col">
        <span className={`text-sm font-medium ${disabled ? "text-muted" : ""}`}>{label}</span>
        {children && <span className="text-xs text-muted">{children}</span>}
      </span>
    </label>
  );
}

const SKIPS = ["alreadySaved", "pictureOnly", "noTrack", "unreadable", "notWritable"] as const;

/** What the extraction would write and what it leaves out. */
export function Preview({
  preview,
  loading,
  error,
  onRetry,
}: {
  preview: ExtractionPreview | undefined;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  const { t, i18n } = useTranslation();
  const headingId = useId();
  const format = (n: number) => n.toLocaleString(i18n.language);
  let body: ReactNode;
  if (loading || (!preview && !error)) {
    body = <p className="m-0 mt-2 text-sm text-muted">{t("library.extract.checking")}</p>;
  } else if (error || !preview) {
    body = (
      <div role="alert" className="mt-2 flex flex-col items-start gap-2 text-sm">
        <p className="m-0 text-danger">{error}</p>
        <ActionButton variant="ghost" size="sm" onClick={onRetry}>
          {t("errors.retry")}
        </ActionButton>
      </div>
    );
  } else {
    const { extract, examples } = preview;
    const skips = SKIPS.filter((key) => preview[key] > 0);
    const more = extract.videos - examples.length;
    body = (
      <>
        <p className="m-0 mt-2 text-base font-medium text-text">
          {extract.files === 0
            ? t("library.extract.nothing")
            : t("library.extract.willSave", { count: extract.files, n: format(extract.files) })}
        </p>
        {skips.length > 0 && (
          <dl className="m-0 mt-2 border-t border-border pt-1">
            {skips.map((key) => (
              <div key={key} className="flex items-baseline justify-between gap-4 py-1 text-sm text-muted">
                <dt>{t(`library.extract.skip.${key}`)}</dt>
                <dd className="m-0 font-mono text-xs tabular-nums">{format(preview[key])}</dd>
              </div>
            ))}
          </dl>
        )}
        {preview.notWritable > 0 && (
          <p className="m-0 mt-2 text-sm text-warning">{t("library.extract.notWritableHelp")}</p>
        )}
        {examples.length > 0 && (
          <details className="group mt-2">
            <summary className="flex min-h-touch cursor-pointer list-none items-center gap-2 text-sm text-accent [&::-webkit-details-marker]:hidden">
              <Icon
                name="chevron-right"
                size={16}
                className="transition-transform duration-fast group-open:rotate-90"
              />
              {t("library.extract.showFiles")}
            </summary>
            <ul className="m-0 max-h-48 space-y-2 overflow-y-auto p-0 font-mono text-xs text-muted">
              {examples
                .flatMap(({ files }) => files)
                .map((file) => (
                  <li key={file} className="[overflow-wrap:anywhere]">
                    {file}
                  </li>
                ))}
              {more > 0 && (
                <li className="font-sans">{t("library.extract.moreVideos", { count: more, n: format(more) })}</li>
              )}
            </ul>
          </details>
        )}
      </>
    );
  }
  return (
    <section aria-labelledby={headingId} className="rounded-md border border-border p-4">
      <h2 id={headingId} className="m-0 text-sm font-semibold text-muted">
        {t("library.translateFolder.preview")}
      </h2>
      <div aria-live="polite">{body}</div>
    </section>
  );
}
