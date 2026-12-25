import { useEffect, useId, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import {
  emptyFolderSettings,
  type AutomationMode,
  type FolderSettingsInput,
  type NoSubtitleChoice,
  type Origin,
  type TriState,
} from "../../../shared/folder-settings";
import { parseCorrectionRuleSets } from "../../../shared/corrections";
import { folderKey, folderPath } from "../../../shared/youtube-folders";
import * as api from "../../api";
import { str } from "../../lib/settings-value";
import { PlaylistSubtitleFields, type PlaylistSubtitles } from "../youtube/PlaylistSubtitleFields";
import { useMutationWithInvalidation, useSettingsQuery, useTasksQuery, useYoutubePlaylistsQuery } from "../../hooks";
import { useTranslation } from "../../i18n";
import { getErrorMessage } from "../../lib";
import { IconButton } from "../../ui/Button";
import { ConfirmProvider, useConfirm } from "../../ui/ConfirmModal";
import { useAskBeforeLeaving } from "../settings/committed-input";
import { ActionButton } from "../../ui/primitives";
import { useSwitchPolyfill } from "../../ui/use-switch-polyfill";
import { listsForFolder } from "../corrections/model";
import { isScanned, skippingAncestor } from "../settings/media-sources/model";
import { pickableTasks, RestoredTasksNote } from "../tasks/RestoredTasksNote";
import { LANGUAGE_OPTIONS } from "../tasks/translation-defaults";
import { FIELDSET, HELP, LEGEND, LINK, SELECT } from "./drawer-styles";
import {
  automationLabel,
  formatSince,
  noSubtitleLabel,
  sourceLabel,
  sourceLanguageName,
  useFolderSettings,
} from "./folder-model";
import { QualityFieldset } from "./QualityFieldset";

const OPTION =
  "flex min-h-touch cursor-pointer items-start gap-3 rounded-sm border border-border p-3 has-[:checked]:border-accent has-[:checked]:bg-accent-soft";
const SOURCE_INHERIT = "inherit";
const SOURCE_ANY = "any";

export interface FolderSettingsTarget {
  folder: string;
  videoCount?: number;
  playlistId?: string;
}

/** The library scan's skip list, for a drawer that can turn a folder's scanning on or off. */
export interface FolderScanControl {
  excluded: string[];
  onToggle: (folder: string) => Promise<string | null>;
}

export function FolderSettingsDrawer({
  target,
  scan,
  onClose,
}: {
  target: FolderSettingsTarget | null;
  scan?: FolderScanControl;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const requestClose = useRef<() => void>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = dialogRef.current;
    if (target && dialog && !dialog.open) dialog.showModal();
    if (!target && dialog?.open) dialog.close();
  }, [target]);

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape already closes a modal dialog; the click only adds backdrop dismissal.
    <dialog
      ref={dialogRef}
      className="side-sheet"
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(event) => {
        event.preventDefault();
        requestClose.current?.();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) requestClose.current?.();
      }}
    >
      {/* The confirmation must live inside the native modal to receive focus. */}
      <ConfirmProvider>
        {target && (
          <FolderSettingsForm
            key={target.folder}
            requestClose={requestClose}
            target={target}
            scan={scan}
            titleId={titleId}
            onDone={() => dialogRef.current?.close()}
          />
        )}
      </ConfirmProvider>
    </dialog>
  );
}

function FolderSettingsForm({
  requestClose,
  target,
  scan,
  titleId,
  onDone,
}: {
  requestClose: Ref<() => void>;
  target: FolderSettingsTarget;
  scan: FolderScanControl | undefined;
  titleId: string;
  onDone: () => void;
}) {
  const { t, i18n } = useTranslation();
  useSwitchPolyfill();
  const view = useFolderSettings();
  const settingsQuery = useSettingsQuery();
  const settings = settingsQuery.data;
  const { folder } = target;
  const root = folderKey(folderPath(str(settings?.youtube_download_dir, "YouTube")));
  const key = folderKey(folder);
  const youtube = root !== "" && key.startsWith(`${root}/`);
  const playlists = useYoutubePlaylistsQuery(youtube);
  const matches = youtube
    ? playlists.data?.playlists.filter((p) => folderKey(p.folder) === key.slice(root.length + 1))
    : undefined;
  const playlist = target.playlistId
    ? matches?.find((p) => p.id === target.playlistId)
    : matches?.length === 1
      ? matches[0]
      : undefined;
  const tasks = useTasksQuery();
  const queryClient = useQueryClient();
  const [edit, setEdit] = useState<{ id: string; changes: Partial<PlaylistSubtitles> } | null>(null);
  const own = view.own(folder);
  const [initial, setInitial] = useState<FolderSettingsInput>(() => (own ? toInput(own) : emptyFolderSettings(folder)));
  const [draft, setDraft] = useState(initial);
  const [loadedOwn, setLoadedOwn] = useState(Boolean(own));
  if (!loadedOwn && own) {
    setLoadedOwn(true);
    setInitial(toInput(own));
    setDraft(toInput(own));
  }
  const folderDirty = JSON.stringify(draft) !== JSON.stringify(initial);
  const playlistDirty =
    edit !== null &&
    (edit.id !== playlist?.id ||
      Boolean(edit.changes.subtitleLanguages?.length) ||
      (edit.changes.captions !== undefined && edit.changes.captions !== playlist.captions) ||
      (edit.changes.subtitleTaskIds !== undefined &&
        JSON.stringify(edit.changes.subtitleTaskIds) !== JSON.stringify(playlist.subtitleTaskIds)));
  const save = useMutationWithInvalidation(async () => {
    if (edit && playlistDirty) {
      if (edit.id !== playlist?.id) throw new Error(t("youtube.notFollowed"));
      await api.updateYoutubePlaylist(edit.id, edit.changes);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["youtube"] }),
        queryClient.invalidateQueries({ queryKey: ["tasks"] }),
      ]);
      setEdit(null);
    }
    if (folderDirty || !playlist) await api.saveFolderSettings(draft);
  });
  const remove = useMutationWithInvalidation(() => api.removeFolderSettings(folder));
  const [error, setError] = useState<string | null>(null);
  const parent = folder.includes("/") ? folder.slice(0, folder.lastIndexOf("/")) : folder === "" ? null : "";
  const inherited = parent === null ? null : view.resolve(parent);
  const folderName = folder === "" ? t("folderSettings.wholeLibrary") : folder.split("/").pop();
  const mediaDir = String(settings?._media_dir ?? "/media").replace(/\/+$/, "");
  const from = (origin: Origin) =>
    origin.from === "global"
      ? t("folderSettings.fromGlobal")
      : t("folderSettings.fromFolder", { folder: origin.path || t("folderSettings.wholeLibrary") });
  const update = (patch: Partial<FolderSettingsInput>) => setDraft((current) => ({ ...current, ...patch }));
  const run = async (action: () => Promise<unknown>) => {
    setError(null);
    try {
      await action();
      onDone();
    } catch (e) {
      setError(getErrorMessage(e));
    }
  };
  const busy = save.isPending || remove.isPending;
  const dirty = folderDirty || playlistDirty;
  useAskBeforeLeaving(dirty);
  const { confirm } = useConfirm();
  const navigate = useNavigate();
  const dismiss = async (destination?: string) => {
    if (busy) return;
    if (
      dirty &&
      !(await confirm({
        title: t("dashboard.preview.discardTitle"),
        message: t("settings.unsavedBanner"),
        confirmLabel: t("dashboard.preview.discardConfirm"),
        cancelLabel: t("dashboard.preview.keepEditing"),
        danger: true,
      }))
    )
      return;
    onDone();
    if (destination) navigate(destination);
  };
  const close = () => void dismiss();
  const askAndRemove = async () => {
    const message = [
      t("folderSettings.removeMessage"),
      own && own.automation !== "inherit" && t("folderSettings.removeHeldBack"),
      dirty && t("folderSettings.removeUnsaved"),
    ];
    const confirmed = await confirm({
      title: t("folderSettings.removeTitle"),
      message: message.filter(Boolean).join("\n\n"),
      confirmLabel: t("folderSettings.remove"),
      danger: true,
    });
    if (confirmed) await run(() => remove.mutateAsync());
  };
  useImperativeHandle(requestClose, () => close);
  const lists = listsForFolder(parseCorrectionRuleSets(String(settings?.correction_rule_sets ?? "[]")), folder).filter(
    (row) => row.list.enabled && (row.direct || row.inheritedFrom !== null),
  );
  const inheritText = <T,>(value: T, label: (value: T) => string, origin: Origin) =>
    t("folderSettings.inheritValue", { value: label(value), from: from(origin) });

  if (view.isLoading || settingsQuery.isLoading || (youtube && (playlists.isLoading || tasks.isLoading))) {
    return (
      <Shell titleId={titleId} name={folderName ?? ""} path={`${mediaDir}/${folder}`} onClose={close}>
        <div className="space-y-3 p-6" aria-busy="true">
          {[0, 1, 2].map((row) => (
            <div key={row} className="h-16 rounded-sm bg-surface-raised" />
          ))}
        </div>
      </Shell>
    );
  }
  const loadError = view.error ?? settingsQuery.error ?? (youtube && (playlists.error ?? tasks.error));
  const expectedId = edit?.id ?? target.playlistId;
  const lostPlaylist = expectedId !== undefined && expectedId !== playlist?.id;
  if (loadError || lostPlaylist) {
    return (
      <Shell titleId={titleId} name={folderName ?? ""} path={`${mediaDir}/${folder}`} onClose={close}>
        <p role="alert" className="p-6 text-sm text-danger">
          {loadError
            ? t("folderSettings.loadFailed", { message: getErrorMessage(loadError) })
            : t("youtube.notFollowed")}
        </p>
      </Shell>
    );
  }

  function renderLibraryOptions() {
    const enabledTasks = view.tasks.filter((task) => task.enabled);
    const optionalTasks = pickableTasks(view.tasks).filter((task) => !task.enabled);
    const inheritedExtra = new Set(
      (inherited?.extraTasks ?? []).map((entry) => entry.taskId).filter((id) => !draft.extraTaskIds.includes(id)),
    );
    const backlog = own?.automation === "new_only" ? own.baselineVideos : target.videoCount;
    const automationOptions: { value: AutomationMode; title: string; detail: string }[] = [
      {
        value: "inherit",
        title:
          parent === null || parent === ""
            ? t("folderSettings.automation.follow")
            : t("folderSettings.automation.followParent"),
        detail:
          inherited && inherited.automation.origin.from === "folder"
            ? inheritText(
                inherited.automation.value,
                () => automationLabel(inherited, t, i18n.language),
                inherited.automation.origin,
              )
            : t("folderSettings.automation.followDetail", {
                translate: t("folderSettings.on"),
                missing: noSubtitleLabel(view.defaults.noSubtitle, t),
              }),
      },
      {
        value: "new_only",
        title: t("folderSettings.automation.newOnly"),
        detail:
          own?.automation === "new_only" && own.newOnlySince
            ? t("folderSettings.automation.newOnlySaved", {
                date: formatSince(own.newOnlySince, i18n.language),
                count: own.baselineVideos,
                n: own.baselineVideos.toLocaleString(i18n.language),
              })
            : backlog !== undefined
              ? t("folderSettings.automation.newOnlyDetail", {
                  count: backlog,
                  n: backlog.toLocaleString(i18n.language),
                })
              : t("folderSettings.automation.newOnlyDetailNoCount"),
      },
      {
        value: "manual",
        title: t("folderSettings.automation.manual"),
        detail: t("folderSettings.automation.manualDetail"),
      },
    ];
    const sourceValue = draft.source.kind === "language" ? draft.source.language : draft.source.kind;
    const resolvedSource = inherited?.source;
    const noSubtitleChoices: NoSubtitleChoice[] = ["inherit", "ask", "transcribe", "transcribe_and_translate"];
    const withoutVideoChoices: TriState[] = ["inherit", "on", "off"];

    return (
      <>
        {scan && folder !== "" && <ScanSwitch folder={folder} scan={scan} />}

        <fieldset className={FIELDSET}>
          <legend className={LEGEND}>{t("folderSettings.automation.legend")}</legend>
          {automationOptions.map((option) => (
            <label key={option.value} className={OPTION}>
              <input
                type="radio"
                name="automation"
                value={option.value}
                checked={draft.automation === option.value}
                onChange={() => update({ automation: option.value })}
                className="mt-1 size-4 shrink-0 accent-accent"
              />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-text">{option.title}</span>
                <span className={`block ${HELP}`}>{option.detail}</span>
              </span>
            </label>
          ))}
        </fieldset>

        <fieldset className={FIELDSET}>
          <legend className={LEGEND}>{t("folderSettings.source.legend")}</legend>
          <label className="flex flex-col gap-1 text-sm font-medium text-text">
            {t("folderSettings.source.translateFrom")}
            <select
              className={SELECT}
              value={sourceValue}
              onChange={(event) => {
                const value = event.target.value;
                update({
                  source:
                    value === SOURCE_INHERIT || value === SOURCE_ANY
                      ? { kind: value }
                      : {
                          kind: "language",
                          language: value,
                          otherLanguages: draft.source.kind === "language" ? draft.source.otherLanguages : false,
                        },
                });
              }}
            >
              {resolvedSource && (
                <option value={SOURCE_INHERIT}>
                  {inheritText(
                    resolvedSource.value,
                    (source) => sourceLabel(source, t, i18n.language),
                    resolvedSource.origin,
                  )}
                </option>
              )}
              <option value={SOURCE_ANY}>{t("folderSettings.source.anyOption")}</option>
              {draft.source.kind === "language" && !LANGUAGE_OPTIONS.some((option) => option.value === sourceValue) && (
                <option value={sourceValue}>{sourceValue}</option>
              )}
              {LANGUAGE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          {draft.source.kind === "language" && (
            <OtherLanguagesSwitch
              language={sourceLanguageName(draft.source.language, i18n.language)}
              checked={draft.source.otherLanguages}
              onChange={(otherLanguages) =>
                draft.source.kind === "language" && update({ source: { ...draft.source, otherLanguages } })
              }
            />
          )}
          <label className="flex flex-col gap-1 text-sm font-medium text-text">
            {t("folderSettings.noSubtitle.label")}
            <select
              className={SELECT}
              value={draft.noSubtitle}
              onChange={(event) => update({ noSubtitle: event.target.value as NoSubtitleChoice })}
            >
              {noSubtitleChoices.map((choice) => (
                <option key={choice} value={choice}>
                  {choice === "inherit"
                    ? inheritText(
                        inherited?.noSubtitle.value ?? view.defaults.noSubtitle,
                        (value) => noSubtitleLabel(value, t),
                        inherited?.noSubtitle.origin ?? { from: "global" },
                      )
                    : noSubtitleLabel(choice, t)}
                </option>
              ))}
            </select>
          </label>
        </fieldset>

        <fieldset className={FIELDSET}>
          <legend className={LEGEND}>{t("folderSettings.languages.legend")}</legend>
          <p className={HELP}>
            {t("folderSettings.languages.global", {
              languages: enabledTasks.map((task) => task.target_lang).join(", ") || t("folderSettings.tag.noLanguage"),
            })}{" "}
            <Link to="/settings/languages" className={LINK}>
              {t("folderSettings.languages.changeGlobally")}
            </Link>
          </p>
          {optionalTasks.length === 0 ? (
            <p className={HELP}>{t("folderSettings.languages.noneToAdd")}</p>
          ) : (
            <>
              <p className="text-sm font-medium text-text">{t("folderSettings.languages.extra")}</p>
              <div className="flex flex-wrap gap-2">
                {optionalTasks.map((task) => {
                  const fromParent = inheritedExtra.has(task.id);
                  return (
                    <label
                      key={task.id}
                      className="inline-flex min-h-touch cursor-pointer items-center gap-2 rounded-full border border-border px-3 text-sm has-[:checked]:border-accent has-[:checked]:bg-accent-soft"
                    >
                      <input
                        type="checkbox"
                        className="size-4 accent-accent"
                        checked={fromParent || draft.extraTaskIds.includes(task.id)}
                        disabled={fromParent}
                        onChange={(event) =>
                          update({
                            extraTaskIds: event.target.checked
                              ? [...draft.extraTaskIds, task.id]
                              : draft.extraTaskIds.filter((id) => id !== task.id),
                          })
                        }
                      />
                      {task.target_lang}
                      {fromParent && (
                        <span className="text-xs text-muted">{t("folderSettings.languages.fromParent")}</span>
                      )}
                    </label>
                  );
                })}
              </div>
            </>
          )}
          <RestoredTasksNote tasks={view.tasks} />
        </fieldset>

        <fieldset className={FIELDSET}>
          <legend className={LEGEND}>{t("folderSettings.withoutVideo.legend")}</legend>
          <div className="flex flex-wrap gap-2">
            {withoutVideoChoices.map((choice) => (
              <label key={choice} className={`${OPTION} items-center py-0`}>
                <input
                  type="radio"
                  name="withoutVideo"
                  checked={draft.withoutVideo === choice}
                  onChange={() => update({ withoutVideo: choice })}
                  className="size-4 shrink-0 accent-accent"
                />
                <span className="text-sm">
                  {choice === "inherit"
                    ? inheritText(
                        inherited?.withoutVideo.value ?? view.defaults.withoutVideo,
                        (on) => t(on ? "folderSettings.withoutVideo.on" : "folderSettings.withoutVideo.off"),
                        inherited?.withoutVideo.origin ?? { from: "global" },
                      )
                    : t(`folderSettings.withoutVideo.${choice}`)}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      </>
    );
  }

  return (
    <Shell
      titleId={titleId}
      name={playlist?.title ?? folderName ?? ""}
      path={`${mediaDir}${folder ? `/${folder}` : ""}`}
      showInheritance={!playlist}
      onClose={close}
    >
      <form
        id={`${titleId}-form`}
        className="flex min-h-0 flex-1 flex-col gap-8 overflow-y-auto px-6 py-6"
        onClickCapture={(event) => {
          if (
            (!dirty && !busy) ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          const link = event.target instanceof Element && event.target.closest("a");
          if (!link || link.target || link.origin !== location.origin) return;
          event.preventDefault();
          void dismiss(link.pathname + link.search + link.hash);
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void run(() => save.mutateAsync());
        }}
      >
        {playlist ? (
          <PlaylistSubtitleFields
            tasks={view.tasks}
            value={{ ...playlist, ...edit?.changes }}
            onChange={(change) => setEdit({ id: playlist.id, changes: { ...edit?.changes, ...change } })}
          />
        ) : (
          renderLibraryOptions()
        )}

        <QualityFieldset
          draft={draft}
          inherited={inherited}
          defaults={view.defaults}
          inheritLabel={(value, origin) => inheritText(value, (label) => label, origin)}
          onChange={update}
        />

        <section aria-labelledby={`${titleId}-corrections`} className="flex flex-col gap-1">
          <h2 id={`${titleId}-corrections`} className={LEGEND}>
            {t("folderSettings.corrections.legend")}
          </h2>
          <p className={HELP}>
            {lists.length === 0
              ? t("folderSettings.corrections.none")
              : lists.map((row) => row.list.name || t("settings.corrections.untitled")).join(", ")}{" "}
            <Link to="/settings?section=corrections" className={LINK}>
              {t("folderSettings.corrections.edit")}
            </Link>
          </p>
        </section>
      </form>

      <footer className="flex flex-wrap items-center gap-2 border-t border-border px-6 py-4">
        {own && (
          <ActionButton variant="danger" size="sm" disabled={busy || playlistDirty} onClick={() => void askAndRemove()}>
            {t("folderSettings.remove")}
          </ActionButton>
        )}
        <p role="alert" className="min-w-0 flex-1 text-sm text-danger">
          {error}
        </p>
        <ActionButton variant="ghost" size="sm" disabled={busy} onClick={close}>
          {t("common.cancel")}
        </ActionButton>
        <button
          type="submit"
          form={`${titleId}-form`}
          disabled={busy}
          className="inline-flex min-h-touch items-center justify-center rounded-sm bg-accent px-4 text-sm font-medium leading-6 text-accent-text hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
        >
          {save.isPending ? t("common.saving") : t("common.save")}
        </button>
      </footer>
    </Shell>
  );
}

function Shell({
  titleId,
  name,
  path,
  showInheritance = false,
  onClose,
  children,
}: {
  titleId: string;
  name: string;
  path: string;
  showInheritance?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <>
      <header className="flex items-start gap-4 border-b border-border px-6 pb-4 pt-6">
        <div className="min-w-0 flex-1">
          <p className={HELP}>{t("folderSettings.title")}</p>
          <h1 id={titleId} className="break-words text-xl font-semibold text-text">
            {name}
          </h1>
          <p className={`mt-1 ${HELP}`}>
            {showInheritance && t("folderSettings.appliesTo")} <bdi className="font-mono">{path}</bdi>
          </p>
        </div>
        <IconButton icon="close" label={t("common.close")} onClick={onClose} />
      </header>
      {children}
    </>
  );
}

function ScanSwitch({ folder, scan }: { folder: string; scan: FolderScanControl }) {
  const { t } = useTranslation();
  const hintId = useId();
  const skippedBy = skippingAncestor(scan.excluded, folder);
  const [state, setState] = useState<"idle" | "saving" | "saved" | "failed">("idle");
  const [error, setError] = useState<string | null>(null);
  const toggle = async () => {
    setState("saving");
    const failure = await scan.onToggle(folder).catch(getErrorMessage);
    setError(failure);
    setState(failure === null ? "saved" : "failed");
  };
  return (
    <div>
      <label className="flex min-h-touch cursor-pointer items-start gap-3 text-sm text-text has-[:disabled]:cursor-not-allowed">
        <input
          type="checkbox"
          switch=""
          checked={isScanned(scan.excluded, folder)}
          disabled={skippedBy !== undefined || state === "saving"}
          onChange={() => void toggle()}
          aria-describedby={hintId}
          className="mt-1 shrink-0 accent-accent"
        />
        <span className="min-w-0">
          <span className="block font-medium leading-6">
            {t("settings.sources.cards.scanned")}
            <span role="status" className="ms-2 text-xs font-normal text-muted">
              {state === "saving" && t("settings.autosave.saving")}
              {state === "saved" && t("settings.autosave.saved")}
            </span>
          </span>
          <span id={hintId} className={`block ${HELP}`}>
            {skippedBy === undefined
              ? t("folderSettings.scan.hint")
              : t("folderSettings.scan.skippedBy", { folder: skippedBy })}
          </span>
        </span>
      </label>
      {state === "failed" && (
        <div className="mt-1 flex items-center gap-2 text-sm">
          <span className="min-w-0 flex-1 break-words text-danger" role="alert">
            {t("settings.saveFailed", { message: error })}
          </span>
          {skippedBy === undefined && (
            <ActionButton variant="ghost" size="sm" onClick={() => void toggle()}>
              {t("errors.retry")}
            </ActionButton>
          )}
        </div>
      )}
    </div>
  );
}

function OtherLanguagesSwitch({
  language,
  checked,
  onChange,
}: {
  language: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
  const hintId = useId();
  return (
    <label className="flex min-h-touch cursor-pointer items-start gap-3 text-sm text-text">
      <input
        type="checkbox"
        switch=""
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        aria-describedby={hintId}
        className="mt-1 shrink-0 accent-accent"
      />
      <span className="min-w-0">
        <span className="block font-medium leading-6">{t("folderSettings.source.otherLanguages", { language })}</span>
        <span id={hintId} className={`block ${HELP}`}>
          {t("folderSettings.source.otherLanguagesHint")}
        </span>
      </span>
    </label>
  );
}

function toInput({
  path,
  automation,
  source,
  noSubtitle,
  extraTaskIds,
  withoutVideo,
  transcriptCleanup,
  qualityChecks,
  reviewPass,
}: FolderSettingsInput): FolderSettingsInput {
  return {
    path,
    automation,
    source,
    noSubtitle,
    extraTaskIds,
    withoutVideo,
    transcriptCleanup,
    qualityChecks,
    reviewPass,
  };
}
