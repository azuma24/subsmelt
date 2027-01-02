import { type FormEvent, useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ListedEmbeddedTrack } from "../../../shared/embedded-subtitles";
import * as api from "../../api";
import { useMutationWithInvalidation, useTasksQuery } from "../../hooks";
import { type TFunction, useTranslation } from "../../i18n";
import { getErrorMessage } from "../../lib";
import { languageName } from "../../lib/language-name";
import { ActionButton } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";
import { chosenLanguage, TranslateTargetField, translationTarget, useTranslateChoice } from "./TranslateTarget";

const LINK =
  "inline-flex min-h-touch items-center rounded-sm px-2 text-sm font-medium hover:underline disabled:cursor-not-allowed disabled:opacity-45";

function trackLanguage(track: ListedEmbeddedTrack, t: TFunction, locale: string): string {
  if (track.resolvedLanguage === "zh") return t("library.embedded.unknownScript");
  const tag = track.resolvedLanguage ?? track.language;
  return tag ? languageName(tag, locale) : t("library.embedded.unknownLanguage");
}

/** What becomes of the track's file, or why it gets none. */
function fileNote(track: ListedEmbeddedTrack, canSave: boolean, t: TFunction): { text: string; tone: string } | null {
  if (track.isBitmap) return { text: t("library.embedded.bitmap"), tone: "text-muted" };
  if (!track.format) return { text: t("library.embedded.unsupported"), tone: "text-muted" };
  if (track.fileState === "free" && !canSave) return null;
  const key = { extracted: "savedAs", taken: "taken", free: "willSave" }[track.fileState];
  return {
    text: t(`library.embedded.${key}`, { file: track.fileName }),
    tone: track.fileState === "extracted" ? "text-success" : "text-muted",
  };
}

interface EmbeddedTrackRowProps {
  videoPath: string;
  revision: string;
  track: ListedEmbeddedTrack;
  picked: boolean;
  canExtract: boolean;
  canTranslate: boolean;
  onToggle: () => void;
}

export function EmbeddedTrackRow({
  videoPath,
  revision,
  track,
  picked,
  canExtract,
  canTranslate,
  onToggle,
}: EmbeddedTrackRowProps) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState<"preview" | "translate" | null>(null);
  const bodyId = useId();
  const noteId = useId();
  const selectable = track.format !== null && track.fileState === "free";
  const language = trackLanguage(track, t, i18n.language);
  const note = fileNote(track, canTranslate, t);
  const noteRef = note ? noteId : undefined;
  const facts = [
    t(`library.embedded.kind.${track.kind}`),
    track.isDefault && t("library.embedded.default"),
    track.format?.toUpperCase() ?? track.codec,
  ].filter(Boolean);
  const show = (what: "preview" | "translate") => setOpen((current) => (current === what ? null : what));
  const text = (
    <span className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
      <span className="font-medium text-text">{language}</span>
      <span className="text-muted">{` · ${facts.join(" · ")}`}</span>
      {track.title && <bdi className="block text-xs text-muted">{track.title}</bdi>}
      {note && (
        <span id={noteId} className={`block text-xs ${note.tone}`}>
          {note.text}
        </span>
      )}
    </span>
  );

  return (
    <li className={`px-3 py-1 ${picked ? "bg-accent-soft" : ""}`}>
      {selectable ? (
        <label className={`flex min-h-touch items-start gap-3 py-2 ${canExtract ? "cursor-pointer" : ""}`}>
          <input
            type="checkbox"
            checked={picked}
            disabled={!canExtract}
            onChange={onToggle}
            className="mt-1 h-4 w-4 shrink-0 accent-accent"
          />
          {text}
        </label>
      ) : (
        // As far in as the tracks with a checkbox, so the languages line up.
        <div className="flex min-h-touch items-start py-2 pl-7">{text}</div>
      )}
      {track.format && (
        <div className="-mt-1 flex flex-wrap gap-1 pl-5">
          <button
            type="button"
            aria-expanded={open === "preview"}
            aria-controls={bodyId}
            aria-describedby={noteRef}
            onClick={() => show("preview")}
            className={`${LINK} text-muted hover:text-text`}
          >
            {t(open === "preview" ? "library.embedded.hidePreview" : "library.embedded.preview")}
          </button>
          <button
            type="button"
            aria-expanded={open === "translate"}
            aria-controls={bodyId}
            aria-describedby={noteRef}
            disabled={!canTranslate || track.fileState === "taken"}
            onClick={() => show("translate")}
            className={`${LINK} text-accent`}
          >
            {t(track.fileState === "extracted" ? "library.embedded.translate" : "library.embedded.extractTranslate")}
          </button>
        </div>
      )}
      <div id={bodyId} hidden={open === null} className="pb-2 pl-7">
        {open === "preview" && <TrackPreview videoPath={videoPath} revision={revision} index={track.index} />}
        {open === "translate" && (
          <TrackTranslateForm
            request={{ videoPath, revision, index: track.index }}
            language={language}
            onClose={() => setOpen(null)}
          />
        )}
      </div>
    </li>
  );
}

function TrackPreview({ videoPath, revision, index }: { videoPath: string; revision: string; index: number }) {
  const { t } = useTranslation();
  const preview = useQuery({
    queryKey: ["embedded-track-preview", videoPath, revision, index],
    queryFn: ({ signal }) => api.previewTrack(videoPath, index, { signal }),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  if (preview.isPending)
    return (
      <p role="status" className="text-sm text-muted">
        {t("library.embedded.previewLoading")}
      </p>
    );
  if (preview.isError)
    return (
      <p role="alert" className="text-sm text-danger">
        {getErrorMessage(preview.error)}
      </p>
    );
  if (preview.data.lines.length === 0)
    return (
      <p role="status" className="text-sm text-muted">
        {t("library.embedded.previewNone", { count: preview.data.minutes })}
      </p>
    );
  return (
    <ol
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region needs focus to be scrolled by keyboard
      tabIndex={0}
      aria-label={t("library.embedded.preview")}
      className="max-h-48 space-y-1 overflow-y-auto rounded-sm bg-surface-raised p-3 text-sm text-text"
    >
      {preview.data.lines.map((line, position) => (
        <li key={position} className="whitespace-pre-line">
          {line.text}
        </li>
      ))}
    </ol>
  );
}

function TrackTranslateForm({
  request,
  language: trackName,
  onClose,
}: {
  request: { videoPath: string; revision: string; index: number };
  language: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { addToast } = useToast();
  const { data: tasks = [] } = useTasksQuery();
  const target = useTranslateChoice();
  const translate = useMutationWithInvalidation(api.translateTrack);
  const into = translationTarget(target.choice);
  const language = chosenLanguage(target.choice);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!into || !language) return;
    translate.mutate(
      { ...request, ...into },
      {
        onSuccess: ({ created }) => {
          addToast(
            t(created ? "scan.translateFile.queued" : "scan.translateFile.alreadyQueued", {
              lang: language.targetLang,
            }),
            created ? "success" : "info",
          );
          onClose();
        },
      },
    );
  };
  return (
    <form
      onSubmit={submit}
      aria-label={t("library.embedded.translateFrom", { language: trackName })}
      className="flex flex-col gap-3 rounded-md border border-border bg-surface-raised p-3"
    >
      <TranslateTargetField tasks={tasks} state={target} />
      {translate.isError && (
        <p role="alert" className="text-xs text-danger">
          {getErrorMessage(translate.error)}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <ActionButton variant="ghost" size="sm" onClick={onClose}>
          {t("common.cancel")}
        </ActionButton>
        <button
          type="submit"
          disabled={!into || translate.isPending}
          className="inline-flex min-h-touch items-center justify-center rounded-sm bg-accent px-4 text-sm font-medium text-accent-text transition-colors hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
        >
          {t(translate.isPending ? "scan.translateFile.submitting" : "scan.translateFile.submit")}
        </button>
      </div>
    </form>
  );
}
