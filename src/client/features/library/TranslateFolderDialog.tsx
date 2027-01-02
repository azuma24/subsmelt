import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "../../i18n";
import * as api from "../../api";
import { useFolderTreeQuery, useMutationWithInvalidation, useTasksQuery } from "../../hooks";
import { getErrorMessage } from "../../lib";
import type { FolderNode } from "../../types";
import { Icon } from "../../ui/Icon";
import { useToast } from "../../ui/Toast";
import type { FolderScope, FolderTranslationRequest } from "../../../shared/translation-batches";
import { chosenLanguage, translationTarget, TranslateTargetField, useTranslateChoice } from "./TranslateTarget";
import { sourceLabel, useFolderSettings } from "../folders/folder-model";
import { FolderTranslationPreview, translationCount } from "./FolderTranslationPreview";

const PREVIEW_STALE_MS = 30_000;
const button =
  "inline-flex min-h-touch items-center justify-center gap-2 rounded-sm px-4 text-sm font-medium transition-colors duration-fast disabled:cursor-not-allowed disabled:opacity-45";

function findFolder(node: FolderNode | undefined, folder: string): FolderNode | undefined {
  if (!node || node.path === folder) return node;
  for (const child of node.children) {
    if (folder === child.path || folder.startsWith(`${child.path}/`)) return findFolder(child, folder);
  }
  return undefined;
}

function videoCounts(node: FolderNode | undefined): Record<FolderScope, number> | null {
  if (!node) return null;
  const nested = node.children.reduce((total, child) => total + child.counts.videos, 0);
  return { folder: node.counts.videos - nested, subfolders: node.counts.videos };
}

export function TranslateFolderButton({ folder, onOpenSettings }: { folder: string; onOpenSettings: () => void }) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    dialogRef.current?.showModal();
    // React never writes the autofocus attribute, so the dialog would focus its close button first.
    dialogRef.current?.querySelector<HTMLInputElement>("input[type=text]")?.focus();
  }, [open]);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`${button} border border-border bg-surface text-text hover:bg-surface-raised`}
      >
        <Icon name="subtitle" size={16} />
        {t("library.translateFolder.open")}
      </button>
      <dialog
        ref={dialogRef}
        aria-labelledby="translate-folder-title"
        onClose={() => setOpen(false)}
        className="m-auto max-h-[calc(100dvh-32px)] w-[calc(100vw-32px)] max-w-160 rounded-md border border-border bg-surface p-0 text-text shadow-2"
      >
        {open && (
          <TranslateFolderForm
            folder={folder}
            onDone={() => dialogRef.current?.close()}
            onOpenSettings={() => {
              dialogRef.current?.close();
              onOpenSettings();
            }}
          />
        )}
      </dialog>
    </>
  );
}

function TranslateFolderForm({
  folder,
  onDone,
  onOpenSettings,
}: {
  folder: string;
  onDone: () => void;
  onOpenSettings: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { addToast } = useToast();
  const ids = { scope: useId(), embedded: useId(), language: useId() };
  const { data: tasks = [] } = useTasksQuery();
  const folders = useFolderSettings();
  const tree = useFolderTreeQuery();
  const target = useTranslateChoice();
  const [scope, setScope] = useState<FolderScope>("subfolders");
  const [embedded, setEmbedded] = useState(true);
  const mutation = useMutationWithInvalidation(api.queueFolderTranslation);

  const counts = videoCounts(findFolder(tree.data?.root, folder));
  const language = chosenLanguage(target.choice);
  const requestTarget = translationTarget(target.choice);
  const request: FolderTranslationRequest | null = requestTarget && { folder, scope, embedded, ...requestTarget };
  const preview = useQuery({
    queryKey: ["folder-translation-preview", request],
    queryFn: ({ signal }) => api.previewFolderTranslation(request!, { signal }),
    enabled: request !== null,
    staleTime: PREVIEW_STALE_MS,
    retry: false,
  });
  const total = preview.data ? translationCount(preview.data) : 0;
  const extract = preview.data?.extract ?? 0;

  const source = folders.isLoading ? null : folders.resolve(folder).source.value;
  const name = folder === "" ? t("library.folders.all") : folder.split("/").pop();
  const format = (n: number) => n.toLocaleString(i18n.language);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!request || !language) return;
    mutation.mutate(request, {
      onSuccess: (result) => {
        onDone();
        addToast(
          result.queued > 0
            ? t("library.translateFolder.queued", {
                count: result.queued,
                n: format(result.queued),
                lang: language.targetLang,
              })
            : t("library.extract.started", { count: result.extracting, n: format(result.extracting) }),
          "success",
        );
      },
    });
  };

  return (
    <form onSubmit={submit} className="flex max-h-[calc(100dvh-32px)] flex-col">
      <header className="flex items-start justify-between gap-4 border-b border-border px-6 pb-4 pt-6">
        <div className="min-w-0">
          <h1 id="translate-folder-title" className="m-0 text-lg font-semibold">
            {t("library.translateFolder.title")}
          </h1>
          <p className="m-0 mt-1 truncate text-xs text-muted">
            {name}
            {folder.includes("/") && <span className="font-mono"> · {folder}</span>}
          </p>
        </div>
        <button
          type="button"
          onClick={onDone}
          aria-label={t("common.close")}
          className="inline-flex min-h-touch min-w-touch items-center justify-center rounded-sm text-muted hover:bg-surface-raised hover:text-text"
        >
          <Icon name="close" />
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-6 py-4">
        <div className="flex flex-col gap-2">
          <span id={ids.language} className="text-sm font-medium">
            {t("library.translateFolder.language")}
          </span>
          <div role="group" aria-labelledby={ids.language} className="flex flex-col gap-3">
            <TranslateTargetField tasks={tasks} state={target} />
          </div>
          <p className="m-0 text-xs text-muted">{t("library.translateFolder.languageHelp")}</p>
        </div>

        <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
          <legend className="mb-2 p-0 text-sm font-medium">{t("library.translateFolder.scope")}</legend>
          {(["folder", "subfolders"] as const).map((option) => (
            <label
              key={option}
              className={`flex min-h-touch cursor-pointer items-start gap-3 rounded-md border p-3 ${scope === option ? "border-accent bg-accent-soft" : "border-border"}`}
            >
              <input
                type="radio"
                name={ids.scope}
                checked={scope === option}
                onChange={() => setScope(option)}
                className="mt-1 h-4 w-4 accent-accent"
              />
              <span className="flex flex-col">
                <span className="text-sm font-medium">{t(`library.translateFolder.scopes.${option}`)}</span>
                {counts && (
                  <span className="text-xs text-muted">
                    {t("library.translateFolder.videos", { count: counts[option], n: format(counts[option]) })}
                  </span>
                )}
              </span>
            </label>
          ))}
        </fieldset>

        <div className="flex flex-col gap-2">
          <label htmlFor={ids.embedded} className="flex min-h-touch cursor-pointer items-start gap-3">
            <input
              id={ids.embedded}
              type="checkbox"
              checked={embedded}
              onChange={(event) => setEmbedded(event.target.checked)}
              className="mt-1 h-4 w-4 accent-accent"
            />
            <span className="flex flex-col">
              <span className="text-sm font-medium">{t("library.translateFolder.embedded")}</span>
              <span className="text-xs text-muted">{t("library.translateFolder.embeddedHelp")}</span>
            </span>
          </label>
          {source && (
            <p className="m-0 flex flex-wrap items-center gap-x-2 rounded-sm bg-surface-raised px-3 py-1 text-xs text-muted">
              {t("folderSettings.tag.source", { value: sourceLabel(source, t, i18n.language) })}
              <button
                type="button"
                onClick={onOpenSettings}
                className="inline-flex min-h-touch items-center text-accent hover:underline"
              >
                {t("library.translateFolder.changeSource")}
              </button>
            </p>
          )}
        </div>

        <FolderTranslationPreview
          preview={preview.data}
          loading={preview.isFetching}
          error={preview.error ? getErrorMessage(preview.error) : null}
          onRetry={() => void preview.refetch()}
          targetLanguageName={language?.targetLang ?? null}
          videosInScope={counts?.[scope] ?? null}
        />

        <p className="m-0 text-xs text-muted">{t("library.translateFolder.lowPriority")}</p>
      </div>

      <footer className="flex flex-col gap-2 border-t border-border px-6 pb-6 pt-4">
        {mutation.error && (
          <p role="alert" className="m-0 text-xs text-danger">
            {getErrorMessage(mutation.error)}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <button
            type="button"
            onClick={onDone}
            className={`${button} border border-border text-text hover:bg-surface-raised`}
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            disabled={total + extract === 0 || preview.isFetching || mutation.isPending}
            className={`${button} bg-accent text-accent-text hover:brightness-110`}
          >
            {mutation.isPending
              ? t("library.translateFolder.queueing")
              : total > 0
                ? t("library.translateFolder.submit", { count: total, n: format(total) })
                : extract > 0
                  ? t("library.extract.submit", { count: extract, n: format(extract) })
                  : t("library.translateFolder.submitNone")}
          </button>
        </div>
      </footer>
    </form>
  );
}
