import { useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "../../i18n";
import * as api from "../../api";
import { useYoutubePlaylistsQuery, useYoutubeVideosQuery } from "../../hooks";
import { ModalShell } from "../../ui/ModalShell";
import { getErrorMessage } from "../../lib";
import type {
  Task,
  YoutubeBackfill,
  YoutubeMedia,
  YoutubePlaylist,
  YoutubePlaylistFields,
  YoutubePreview,
} from "../../types";
import { FORM_CONTROL_CLS, FORM_LABEL_CLS } from "../../ui/form-classes";
import { ActionButton, IconButton, Select } from "../../ui/primitives";
import { Segmented } from "./parts";
import { availabilityLabel, followKind, followUrl, type FollowKind } from "./format";
import {
  estimateSelection,
  formatGigabytes,
  includedEntries,
  listedEntries,
  onlyNarrows,
  postedPerMonth,
  releasableCount,
} from "./estimate";
import { MonthPicker, monthKey, type YearMonth } from "./MonthPicker";
import { Icon } from "../../ui/Icon";
import { folderTakenBy } from "../../../shared/youtube-folders";
import { FolderMoveBanner } from "./FolderMoveBanner";
import { FolderMoveStep, useFolderMove } from "./FolderMoveStep";
import { PlaylistNameFields } from "./PlaylistNameFields";
import { KnowledgeBaseGuideButton } from "./KnowledgeBaseGuide";

type BackfillKind = YoutubeBackfill["kind"];
type VideoMedia = Extract<YoutubeMedia, { type: "video" }>;

const CHECK_INTERVALS = [15, 60, 360, 1440] as const;
// Above this many videos a save has to be confirmed, so a big channel is never bulk-downloaded by one click.
const LARGE_DOWNLOAD = 100;
// A channel's include switch and the kind of upload it covers.
const INCLUDE_KINDS = [
  ["shorts", "short"],
  ["live", "live"],
] as const;
const HEIGHTS: VideoMedia["maxHeight"][] = [480, 720, 1080, 1440, 2160];
const DEFAULT_VIDEO: VideoMedia = { type: "video", maxHeight: 1080, codec: "h264", container: "mp4" };

interface FollowPlaylistDialogProps {
  /** Present when editing a followed playlist; absent when following a new one. */
  playlist?: YoutubePlaylist;
  /** What a new follow is for; an edit takes it from the playlist. */
  kind?: FollowKind;
  tasks: Task[];
  folderRoot: string;
  onClose: () => void;
  onSaved: (playlistId: string, title: string, created: boolean) => void;
}

function currentMonth(): YearMonth {
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth() + 1 };
}

function previousMonth({ year, month }: YearMonth): YearMonth {
  return month === 1 ? { year: year - 1, month: 12 } : { year, month: month - 1 };
}

function monthFromDate(date: string): YearMonth {
  const [year, month] = date.split("-").map(Number);
  return { year, month };
}

function Field({
  label,
  htmlFor,
  children,
  className = "",
}: {
  label: string;
  htmlFor: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={className}>
      <label htmlFor={htmlFor} className={FORM_LABEL_CLS}>
        {label}
      </label>
      {children}
    </div>
  );
}

const hintCls = "text-xs leading-5 text-faint";

const lastSegment = (folder: string) => folder.split("/").at(-1) ?? folder;
const parentOf = (folder: string) => folder.split("/").slice(0, -1).join("/");

export function FollowPlaylistDialog({
  playlist,
  kind: newKind = "playlist",
  tasks,
  folderRoot,
  onClose,
  onSaved,
}: FollowPlaylistDialogProps) {
  const { t } = useTranslation();
  const kind = playlist ? followKind(playlist.id) : newKind;
  const isChannel = kind === "channel";
  // Channel wording where it differs; everything else is shared with playlists.
  const say = (key: string) => t(isChannel ? `youtube.dialog.channel.${key}` : `youtube.dialog.${key}`);
  const ids = {
    title: useId(),
    url: useId(),
    keep: useId(),
    existing: useId(),
    confirm: useId(),
    include: useId(),
    langs: useId(),
    fmt: useId(),
    height: useId(),
    codec: useId(),
    file: useId(),
    mode: useId(),
    subs: useId(),
    every: useId(),
    secondBrain: useId(),
  };
  const editing = Boolean(playlist);
  const today = currentMonth();
  const enabledTasks = tasks.filter((task) => task.enabled === 1);

  const [url, setUrl] = useState(playlist ? followUrl(playlist.id) : "");
  const [preview, setPreview] = useState<YoutubePreview | null>(null);
  const [lookingUp, setLookingUp] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [media, setMedia] = useState<YoutubeMedia>(playlist?.media ?? { type: "audio", format: "m4a" });
  const [lastVideo, setLastVideo] = useState<VideoMedia>(
    playlist?.media.type === "video" ? playlist.media : DEFAULT_VIDEO,
  );
  const initialBackfill = playlist?.backfill ?? { kind: "none" };
  const [backfillKind, setBackfillKind] = useState<BackfillKind>(initialBackfill.kind);
  const [since, setSince] = useState<YearMonth>(
    "date" in initialBackfill ? monthFromDate(initialBackfill.date) : previousMonth(today),
  );
  const [taskIds, setTaskIds] = useState<number[]>(playlist?.subtitleTaskIds ?? enabledTasks.map((task) => task.id));
  const [mode, setMode] = useState(playlist?.mode ?? "auto");
  const [captions, setCaptions] = useState(playlist?.captions ?? "prefer_youtube");
  const [every, setEvery] = useState(playlist?.checkEveryMinutes ?? 60);
  const [folder, setFolder] = useState(playlist ? lastSegment(playlist.folder) : "");
  // The folder a lookup filled in, so a new lookup can replace it without overwriting one the user typed.
  const autoFolderRef = useRef<string | null>(null);
  const [name, setName] = useState(playlist?.name ?? "");
  const autoNameRef = useRef<string | null>(null);
  const follows = useYoutubePlaylistsQuery().data?.playlists ?? [];
  const move = useFolderMove(playlist?.id ?? null);
  const folderRef = useRef<HTMLInputElement>(null);
  const backToForm = () => {
    // The form shows again before focus moves, or the field would still be hidden.
    flushSync(move.back);
    folderRef.current?.focus();
  };
  const urlRef = useRef(url);
  const queryClient = useQueryClient();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // The choice the large-download confirmation was given for; any other choice needs its own.
  const [confirmedFor, setConfirmedFor] = useState<string | null>(null);
  const [include, setInclude] = useState(playlist?.include ?? { shorts: false, live: false });
  const [secondBrain, setSecondBrain] = useState(playlist?.secondBrainExport ?? false);
  const sharingTouchedRef = useRef(false);

  // A saved cutoff in the middle of a month stays as it is until another month is picked.
  const sinceDate =
    "date" in initialBackfill && initialBackfill.date.startsWith(monthKey(since))
      ? initialBackfill.date
      : `${monthKey(since)}-01`;
  const backfill: YoutubeBackfill =
    backfillKind === "posted_since" ? { kind: backfillKind, date: sinceDate } : { kind: backfillKind };
  const videos = useYoutubeVideosQuery(playlist?.id ?? null).data?.videos;
  const entries = useMemo(
    () => includedEntries(preview?.entries ?? listedEntries(videos ?? []), include),
    [preview, videos, include],
  );
  const monthCounts = useMemo(() => postedPerMonth(entries), [entries]);
  const estimate = preview ? estimateSelection(entries, backfill, media) : null;
  // How many Shorts and live streams the channel has: from the preview when following, from the list when editing.
  const kindCount = (kind: "short" | "live") =>
    preview ? preview.entries.filter((e) => e.kind === kind).length : (playlist?.counts.byKind[kind] ?? 0);

  const lookUp = async () => {
    setLookingUp(true);
    setLookupError(null);
    const requested = url;
    try {
      const result = await api.previewYoutubePlaylist(requested, kind);
      if (urlRef.current !== requested) return;
      setPreview(result);
      const suggested = result.name === result.title ? "" : result.name;
      if (!name || name === autoNameRef.current) {
        setName(suggested);
        autoNameRef.current = suggested;
      }
      if (!folder || folder === autoFolderRef.current) {
        setFolder(result.folder);
        autoFolderRef.current = result.folder;
      }
      // A channel whose playlists are all shared shares the next one too, until the switch is touched.
      if (!sharingTouchedRef.current) setSecondBrain(result.shared);
    } catch (error) {
      if (urlRef.current !== requested) return;
      setPreview(null);
      setLookupError(getErrorMessage(error));
    } finally {
      setLookingUp(false);
    }
  };

  const chooseMediaType = (type: YoutubeMedia["type"]) => {
    if (type === media.type) return;
    if (media.type === "video") setLastVideo(media);
    setMedia(type === "audio" ? { type: "audio", format: "m4a" } : lastVideo);
  };
  const setVideo = (patch: Partial<VideoMedia>) => media.type === "video" && setMedia({ ...media, ...patch });
  const toggleTask = (id: number) =>
    setTaskIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const fields: YoutubePlaylistFields = {
    name: name.trim() || null,
    folder: playlist ? playlist.folder : folder.trim() || preview?.folder || "",
    enabled: playlist?.enabled ?? true,
    mode,
    backfill,
    media,
    captions,
    subtitleTaskIds: taskIds,
    checkEveryMinutes: every,
    include,
    secondBrainExport: secondBrain,
  };
  // Videos this save can start downloading: the preview's estimate for a new follow; for an edit
  // that widens the backfill, the ones it left out that the new choice keeps, until the list loads
  // at most every skipped one.
  const released =
    !playlist || onlyNarrows(playlist.backfill, backfill)
      ? 0
      : videos
        ? releasableCount(videos, backfill, new Date().toISOString().slice(0, 10))
        : (playlist.counts.byStatus.skipped ?? 0);
  // Turning a kind on applies the backfill to it, so it can release that many too.
  const turnedOn = INCLUDE_KINDS.filter(([key]) => playlist && include[key] && !playlist.include[key]).map(
    ([, kind]) => kind,
  );
  const atStake = playlist
    ? released + (backfill.kind !== "none" ? turnedOn.reduce((sum, kind) => sum + kindCount(kind), 0) : 0)
    : (estimate?.videos ?? 0);
  const needsConfirm = atStake > LARGE_DOWNLOAD;
  const stake = JSON.stringify([preview?.id ?? null, backfill, include]);
  const folderTaken = playlist ? undefined : folderTakenBy(fields.folder, follows);
  const folderError = folderTaken ? t("youtube.dialog.folderInUse", { title: folderTaken.title }) : move.refusal;
  const canSubmit =
    (editing || (preview !== null && !preview.followed)) && (!needsConfirm || confirmedFor === stake) && !folderTaken;
  const [movedTo, setMovedTo] = useState<string | null>(null);
  const folderChanged = playlist !== undefined && folder.trim() !== lastSegment(movedTo ?? playlist.folder);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit || saving) return;
    setSaving(true);
    setSaveError(null);
    if (folderChanged) {
      const confirming = await move.review(folder.trim());
      setSaving(false);
      // Save held focus and was disabled while it asked; a refusal is read at the field it is about.
      if (!confirming) folderRef.current?.focus();
      return;
    }
    await save();
  };

  const save = async (afterMove = false) => {
    try {
      if (playlist) {
        const { backfill: nextBackfill, folder: _folder, ...rest } = fields;
        await api.updateYoutubePlaylist(playlist.id, rest);
        if (JSON.stringify(nextBackfill) !== JSON.stringify(playlist.backfill))
          await api.changeYoutubeBackfill(playlist.id, nextBackfill);
        onSaved(playlist.id, name.trim() || playlist.youtubeTitle, false);
      } else if (preview) {
        const { channel, channelId } = preview;
        await api.followYoutubePlaylist({ url: preview.id, title: preview.title, channel, channelId, ...fields });
        onSaved(preview.id, name.trim() || preview.title, true);
      }
    } catch (error) {
      const message = getErrorMessage(error);
      setSaveError(afterMove ? t("youtube.folderMove.savedAfterMove", { error: message }) : message);
      setSaving(false);
      void queryClient.invalidateQueries({ queryKey: ["youtube"] });
    }
  };

  const confirmMove = async () => {
    const target = move.plan?.folder.to ?? null;
    const moved = await move.run();
    void queryClient.invalidateQueries({ queryKey: ["youtube"] });
    if (!moved) return;
    setMovedTo(target);
    backToForm();
    setSaving(true);
    await save(true);
  };

  const estimateText = !estimate
    ? null
    : estimate.videos === 0
      ? say("estimateNothing")
      : t(estimate.approximate ? "youtube.dialog.estimateAbout" : "youtube.dialog.estimate", {
          videos: estimate.videos,
          hours: estimate.hours.toFixed(1),
          size: formatGigabytes(estimate.gigabytes),
        });

  return (
    <ModalShell
      onClose={move.moving ? () => undefined : onClose}
      labelledBy={ids.title}
      overlayClassName="fixed inset-0 z-50 flex items-stretch justify-center bg-scrim md:items-center md:p-6"
      panelClassName="flex w-full flex-col overflow-hidden bg-surface outline-hidden md:max-h-[90dvh] md:max-w-[640px] md:rounded-md md:border md:border-border"
    >
      <div className="flex min-h-12 shrink-0 items-center justify-between gap-3 border-b border-border px-4">
        <h3 id={ids.title} className="text-base font-semibold text-text">
          {playlist ? t("youtube.dialog.editTitle", { title: playlist.title }) : say("title")}
        </h3>
        <IconButton icon="close" label={t("common.close")} onClick={onClose} disabled={move.moving} />
      </div>

      {move.plan && (
        <div className="flex-1 overflow-y-auto px-4 py-4">
          <FolderMoveStep plan={move.plan} folderRoot={folderRoot} error={move.error} />
        </div>
      )}
      <form
        id={`${ids.title}-form`}
        onSubmit={submit}
        hidden={move.plan !== null}
        className="flex-1 space-y-6 overflow-y-auto px-4 py-4"
      >
        {playlist && (
          <FolderMoveBanner
            playlist={playlist}
            onSettled={(to) => {
              setMovedTo(to);
              setFolder(lastSegment(to));
              move.clearRefusal();
              folderRef.current?.focus();
            }}
          />
        )}
        <div>
          <label htmlFor={ids.url} className={FORM_LABEL_CLS}>
            {say("link")}
          </label>
          <div className="flex gap-2">
            <input
              id={ids.url}
              type={isChannel ? "text" : "url"}
              value={url}
              readOnly={editing}
              onChange={(e) => {
                setUrl(e.target.value);
                urlRef.current = e.target.value;
                setPreview(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !editing) {
                  e.preventDefault();
                  void lookUp();
                }
              }}
              placeholder={isChannel ? "https://www.youtube.com/@…" : "https://www.youtube.com/playlist?list=…"}
              className={`${FORM_CONTROL_CLS} min-h-touch min-w-0 flex-1 ${editing ? "text-muted" : ""}`}
            />
            {!editing && (
              <ActionButton variant="ghost" onClick={() => void lookUp()} disabled={!url.trim()} busy={lookingUp}>
                {lookingUp ? t("youtube.dialog.lookingUp") : t("youtube.dialog.lookUp")}
              </ActionButton>
            )}
          </div>
          {!editing && <p className={`mt-1 ${hintCls}`}>{say("linkHint")}</p>}
          {lookupError && (
            <p role="alert" className="mt-1 flex items-center gap-1 text-xs leading-5 text-danger">
              <Icon name="error" />
              {lookupError}
            </p>
          )}
        </div>

        {preview && (
          <div
            className={`flex gap-3 rounded-md border px-4 py-3 ${preview.followed ? "border-warning-line bg-warning-soft" : "border-success-line bg-success-soft"}`}
          >
            <Icon
              name={preview.followed ? "warning" : "done"}
              className={preview.followed ? "text-warning" : "text-success"}
            />
            <div className="min-w-0 text-sm leading-6 text-text">
              <b className="font-semibold">{preview.title}</b>
              {[
                availabilityLabel(preview.availability, t),
                preview.channel && preview.channel !== preview.title
                  ? t("youtube.dialog.by", { channel: preview.channel })
                  : null,
              ]
                .filter(Boolean)
                .map((part) => ` · ${part}`)}
              <p className={hintCls}>
                {preview.followed
                  ? say("alreadyFollowed")
                  : t("youtube.dialog.videosSummary", { count: preview.count, unavailable: preview.unavailable })}
              </p>
            </div>
          </div>
        )}

        {(editing || preview) && (
          <PlaylistNameFields
            name={name}
            onName={setName}
            youtubeTitle={playlist?.youtubeTitle ?? preview?.title ?? ""}
            folderPrefix={[folderRoot, parentOf(playlist?.folder ?? "")].filter(Boolean).join("/")}
            folder={folder}
            onFolder={(next) => {
              setFolder(next);
              move.clearRefusal();
            }}
            folderHint={t(editing ? "youtube.dialog.folderMoveHint" : "youtube.dialog.folderHint")}
            folderError={folderError}
            folderRef={folderRef}
          />
        )}

        <div className="space-y-3">
          <span id={ids.keep} className={FORM_LABEL_CLS}>
            {t("youtube.dialog.keep")}
          </span>
          <Segmented
            labelId={ids.keep}
            value={media.type}
            onChange={chooseMediaType}
            options={[
              { value: "audio", label: t("youtube.dialog.audio"), hint: t("youtube.dialog.audioHint") },
              { value: "video", label: t("youtube.dialog.video"), hint: t("youtube.dialog.videoHint") },
            ]}
          />
          {media.type === "audio" ? (
            <Field label={t("youtube.dialog.format")} htmlFor={ids.fmt} className="md:max-w-[200px]">
              <Select
                id={ids.fmt}
                value={media.format}
                onChange={(value) => setMedia({ type: "audio", format: value as "m4a" | "opus" })}
              >
                <option value="m4a">m4a (AAC)</option>
                <option value="opus">opus</option>
              </Select>
            </Field>
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_minmax(0,1fr)]">
              <Field label={t("youtube.dialog.quality")} htmlFor={ids.height}>
                <Select
                  id={ids.height}
                  value={String(media.maxHeight)}
                  onChange={(value) => setVideo({ maxHeight: Number(value) as VideoMedia["maxHeight"] })}
                >
                  {HEIGHTS.map((h) => (
                    <option key={h} value={h}>
                      {h}p
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={t("youtube.dialog.codec")} htmlFor={ids.codec}>
                <Select
                  id={ids.codec}
                  value={media.codec}
                  onChange={(value) => setVideo({ codec: value as VideoMedia["codec"] })}
                >
                  <option value="h264">{t("youtube.dialog.codecH264")}</option>
                  <option value="vp9">VP9</option>
                  <option value="av1">AV1</option>
                  <option value="any">{t("youtube.dialog.codecAny")}</option>
                </Select>
              </Field>
              <Field label={t("youtube.dialog.file")} htmlFor={ids.file}>
                <Select
                  id={ids.file}
                  value={media.container}
                  onChange={(value) => setVideo({ container: value as VideoMedia["container"] })}
                >
                  <option value="mp4">mp4</option>
                  <option value="mkv">mkv</option>
                </Select>
              </Field>
            </div>
          )}
        </div>

        {isChannel && (
          <div className="space-y-2">
            <span id={ids.include} className={FORM_LABEL_CLS}>
              {t("youtube.dialog.channel.include")}
            </span>
            <div role="group" aria-labelledby={ids.include} className="flex flex-wrap gap-2">
              {INCLUDE_KINDS.map(([key, kind]) => (
                <label
                  key={key}
                  className="flex min-h-touch cursor-pointer items-center gap-2 rounded-sm border border-border bg-surface-raised px-3 text-sm text-text has-[:checked]:border-accent has-[:checked]:bg-accent-soft"
                >
                  <input
                    type="checkbox"
                    checked={include[key]}
                    onChange={(e) => setInclude({ ...include, [key]: e.target.checked })}
                    className="accent-accent"
                  />
                  {t(`youtube.dialog.channel.${key}`)}
                  {(preview || editing) && <span className="tabular-nums text-faint">{kindCount(kind)}</span>}
                </label>
              ))}
            </div>
            <p className={hintCls}>{t("youtube.dialog.channel.includeHint")}</p>
          </div>
        )}

        <div className="space-y-3">
          <span id={ids.existing} className={FORM_LABEL_CLS}>
            {say("existing")}
          </span>
          <Segmented
            labelId={ids.existing}
            value={backfillKind}
            onChange={setBackfillKind}
            options={[
              { value: "all", label: t("youtube.dialog.all") },
              { value: "none", label: t("youtube.dialog.none") },
              { value: "posted_since", label: t("youtube.dialog.postedSince") },
            ]}
          />
          {backfillKind === "posted_since" && (
            <div className="flex items-center gap-2">
              <span className={hintCls}>{t("youtube.dialog.from")}</span>
              <MonthPicker value={since} onChange={setSince} counts={monthCounts} today={today} />
            </div>
          )}
          {estimateText && (
            <div aria-live="polite" className="rounded-sm bg-surface-raised px-3 py-2 text-sm leading-6 text-text">
              {estimateText}
              {estimate?.approximate && estimate.videos > 0 && (
                <p className={hintCls}>{t("youtube.dialog.estimateAboutNote")}</p>
              )}
            </div>
          )}
          {backfillKind === "none" && <p className={hintCls}>{t("youtube.dialog.pickLater")}</p>}
          {needsConfirm && (
            <label
              htmlFor={ids.confirm}
              className="flex min-h-touch cursor-pointer items-center gap-3 rounded-sm border border-warning-line bg-warning-soft px-3 text-sm text-text"
            >
              <input
                id={ids.confirm}
                type="checkbox"
                checked={confirmedFor === stake}
                onChange={(e) => setConfirmedFor(e.target.checked ? stake : null)}
                className="accent-accent"
              />
              {t(editing ? "youtube.dialog.confirmLargeEdit" : "youtube.dialog.confirmLarge", { count: atStake })}
            </label>
          )}
          <p className={hintCls}>{say("laterKept")}</p>
        </div>

        <div className="space-y-3">
          <span id={ids.langs} className={FORM_LABEL_CLS}>
            {t("youtube.dialog.subtitlesIn")}
          </span>
          {enabledTasks.length === 0 ? (
            <p className={hintCls}>{t("youtube.dialog.noLanguages")}</p>
          ) : (
            <div role="group" aria-labelledby={ids.langs} className="flex flex-wrap gap-2">
              {enabledTasks.map((task) => (
                <label
                  key={task.id}
                  className="flex min-h-touch cursor-pointer items-center gap-2 rounded-sm border border-border bg-surface-raised px-3 text-sm text-text has-[:checked]:border-accent has-[:checked]:bg-accent-soft"
                >
                  <input
                    type="checkbox"
                    checked={taskIds.includes(task.id)}
                    onChange={() => toggleTask(task.id)}
                    className="accent-accent"
                  />
                  {task.target_lang}
                </label>
              ))}
            </div>
          )}
          <ul
            aria-label={t("youtube.dialog.routesLabel")}
            className="space-y-1 rounded-sm border border-border px-3 py-2"
          >
            {(
              [
                ["=", "routeSame"],
                ["cc", "routeCaptions"],
                ["→", "routeTranslate"],
              ] as const
            ).map(([glyph, key]) => (
              <li key={key} className="flex gap-3 text-xs leading-5 text-muted">
                <span aria-hidden="true" className="w-5 shrink-0 text-center font-mono text-faint">
                  {glyph}
                </span>
                {t(`youtube.dialog.${key}`)}
              </li>
            ))}
          </ul>
          <p className={hintCls}>{t("youtube.dialog.languagesHint")}</p>
        </div>

        <div className="space-y-2">
          <label
            htmlFor={ids.secondBrain}
            className="flex min-h-touch cursor-pointer items-center gap-3 rounded-sm border border-border bg-surface-raised px-3 text-sm text-text has-[:checked]:border-accent has-[:checked]:bg-accent-soft"
          >
            <input
              id={ids.secondBrain}
              type="checkbox"
              checked={secondBrain}
              onChange={(e) => {
                sharingTouchedRef.current = true;
                setSecondBrain(e.target.checked);
              }}
              aria-describedby={`${ids.secondBrain}-hint`}
              className="accent-accent"
            />
            {t("youtube.knowledgeBase.switch")}
          </label>
          <p id={`${ids.secondBrain}-hint`} className={hintCls}>
            {t("youtube.knowledgeBase.switchHint")}
          </p>
          <KnowledgeBaseGuideButton />
        </div>

        <details className="rounded-sm border border-border px-3">
          <summary className="flex min-h-touch cursor-pointer items-center text-sm font-medium text-text">
            {t("youtube.dialog.more")}
          </summary>
          <div className="grid grid-cols-1 gap-3 pb-3 md:grid-cols-2">
            <Field label={t("youtube.dialog.modeLabel")} htmlFor={ids.mode}>
              <Select id={ids.mode} value={mode} onChange={(value) => setMode(value as "auto" | "manual")}>
                <option value="auto">{t("youtube.dialog.modeAuto")}</option>
                <option value="manual">{t("youtube.dialog.modeManual")}</option>
              </Select>
            </Field>
            <Field label={t("youtube.dialog.captionsLabel")} htmlFor={ids.subs}>
              <Select
                id={ids.subs}
                value={captions}
                onChange={(value) => setCaptions(value as "prefer_youtube" | "whisper_only")}
              >
                <option value="prefer_youtube">{t("youtube.dialog.captionsPrefer")}</option>
                <option value="whisper_only">{t("youtube.dialog.captionsWhisper")}</option>
              </Select>
            </Field>
            <Field label={t("youtube.dialog.everyLabel")} htmlFor={ids.every}>
              <Select id={ids.every} value={String(every)} onChange={(value) => setEvery(Number(value))}>
                {[...new Set([...CHECK_INTERVALS, every])].map((minutes) => (
                  <option key={minutes} value={minutes}>
                    {t(`youtube.dialog.every${minutes}`, { defaultValue: `${minutes} min` })}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        </details>
        {saveError && (
          <p role="alert" className="flex items-center gap-1 text-xs leading-5 text-danger">
            <Icon name="error" />
            {saveError}
          </p>
        )}
      </form>

      {move.plan && (
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-3">
          <button
            type="button"
            onClick={backToForm}
            disabled={move.moving}
            className="min-h-touch rounded-sm px-4 text-sm font-medium text-muted hover:bg-surface-raised hover:text-text disabled:opacity-45"
          >
            {t("youtube.folderMove.back")}
          </button>
          <ActionButton onClick={() => void confirmMove()} busy={move.moving} autoFocus>
            {move.progress
              ? t("youtube.folderMove.progress", { ...move.progress })
              : t(move.moving ? "youtube.folderMove.moving" : "youtube.folderMove.confirm")}
          </ActionButton>
        </div>
      )}
      <div
        hidden={move.plan !== null}
        className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-3"
      >
        <button
          type="button"
          onClick={onClose}
          className="min-h-touch rounded-sm px-4 text-sm font-medium text-muted hover:bg-surface-raised hover:text-text"
        >
          {t("common.cancel")}
        </button>
        <button
          type="submit"
          form={`${ids.title}-form`}
          disabled={!canSubmit || saving}
          className="inline-flex min-h-touch items-center justify-center rounded-sm bg-accent px-4 text-sm font-medium text-accent-text hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
        >
          {saving ? t("common.saving") : editing ? t("common.save") : say("submit")}
        </button>
      </div>
    </ModalShell>
  );
}
