import { useId, useRef, useState, type ChangeEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "../../../i18n";
import * as api from "../../../api";
import { useConfirm } from "../../../ui/ConfirmModal";
import { useYoutubeStatusQuery } from "../../../hooks";
import { getErrorMessage } from "../../../lib";
import { str } from "../../../lib/settings-value";
import { FORM_CONTROL_CLS, FORM_LABEL_CLS } from "../../../ui/form-classes";
import { ActionButton } from "../../../ui/primitives";
import { useCommittedInput } from "../committed-input";
import { YoutubeSharedPlaylists } from "./YoutubeSharedPlaylists";

type StatusState = { tone: "off" | "ok" | "warn" | "bad"; text: string };

const TONE_CLS: Record<StatusState["tone"], string> = {
  off: "text-faint",
  ok: "text-success",
  warn: "text-warning",
  bad: "text-danger",
};
const TONE_GLYPH: Record<StatusState["tone"], string> = { off: "○", ok: "✓", warn: "!", bad: "✕" };

interface YoutubeSectionProps {
  settings: Record<string, unknown>;
  updateAndSave: (key: string, value: unknown) => void;
}

function StatusLine({ state }: { state: StatusState }) {
  return (
    <p role="status" className={`text-xs leading-5 ${TONE_CLS[state.tone]}`}>
      <span aria-hidden="true">{TONE_GLYPH[state.tone]} </span>
      {state.text}
    </p>
  );
}

export function YoutubeSection({ settings, updateAndSave }: YoutubeSectionProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const statusQuery = useYoutubeStatusQuery();
  const downloadId = useId();
  const downloadFolder = useCommittedInput(str(settings.youtube_download_dir, "YouTube"), (value) =>
    updateAndSave("youtube_download_dir", value),
  );
  const [updating, setUpdating] = useState(false);
  const [updateResult, setUpdateResult] = useState<StatusState | null>(null);

  const updateDownloader = async () => {
    setUpdating(true);
    try {
      const result = await api.updateYtdlp();
      setUpdateResult({ tone: "ok", text: t("settings.youtube.updated", { version: result.version ?? "?" }) });
      await queryClient.invalidateQueries({ queryKey: ["youtube", "status"] });
    } catch (error) {
      setUpdateResult({ tone: "bad", text: t("settings.youtube.updateFailed", { error: getErrorMessage(error) }) });
    }
    setUpdating(false);
  };

  const notes = statusQuery.data?.notes;
  const ytdlp = statusQuery.data?.ytdlp;
  const cookies = statusQuery.data?.cookies;

  return (
    <div data-testid="primary-content" className="space-y-6">
      <div className="space-y-2 md:max-w-[420px]">
        <label htmlFor={downloadId} className={FORM_LABEL_CLS}>
          {t("settings.youtube.downloadFolder")}
        </label>
        <div className="flex items-center gap-2">
          <span
            className="min-w-0 max-w-[45%] shrink truncate font-mono text-xs text-faint"
            dir="rtl"
            title={str(settings._media_dir, "/media").replace(/\/+$/, "")}
          >
            <bdi>{str(settings._media_dir, "/media").replace(/\/+$/, "")}</bdi>
          </span>
          <span className="-ml-1 font-mono text-xs text-faint">/</span>
          <input
            id={downloadId}
            {...downloadFolder}
            onChange={(e) => downloadFolder.onChange(e.target.value)}
            className={`${FORM_CONTROL_CLS} min-h-touch min-w-0`}
          />
        </div>
        <p className="text-xs leading-5 text-faint">{t("settings.youtube.downloadFolderHint")}</p>
      </div>

      <div className="space-y-2 md:max-w-[420px]">
        <span className={FORM_LABEL_CLS}>{t("settings.youtube.notesFolder")}</span>
        <p className="font-mono text-sm text-text [overflow-wrap:anywhere]">{notes?.path ?? "…"}</p>
        {notes && (
          <StatusLine
            state={
              notes.writable
                ? { tone: "ok", text: t("settings.youtube.notesWritable") }
                : {
                    tone: "warn",
                    text: t(notes.exists ? "settings.youtube.notesReadOnly" : "settings.youtube.notesMissing"),
                  }
            }
          />
        )}
      </div>

      <YoutubeSharedPlaylists />

      <CookiesRow present={cookies?.present} updatedAt={cookies?.updatedAt ?? null} />

      <div className="space-y-2">
        <span className={FORM_LABEL_CLS}>{t("settings.youtube.downloader")}</span>
        <div className="flex flex-wrap items-center gap-3">
          <span className="font-mono text-sm text-text">
            {ytdlp ? (ytdlp.available ? `yt-dlp ${ytdlp.version}` : t("settings.youtube.notInstalled")) : "…"}
          </span>
          <ActionButton
            variant="ghost"
            size="sm"
            onClick={() => void updateDownloader()}
            busy={updating}
            disabled={ytdlp?.available === false}
          >
            {updating ? t("settings.youtube.updating") : t("settings.youtube.updateNow")}
          </ActionButton>
        </div>
        {updateResult && <StatusLine state={updateResult} />}
      </div>
    </div>
  );
}

/** Upload or remove cookies.txt. The server only ever reports whether a file is there and since when. */
function CookiesRow({ present, updatedAt }: { present: boolean | undefined; updatedAt: string | null }) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const { confirm } = useConfirm();
  const fileRef = useRef<HTMLInputElement>(null);
  const labelId = useId();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<StatusState | null>(null);

  const run = async (work: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await work();
      setResult({ tone: "ok", text: done });
      await queryClient.invalidateQueries({ queryKey: ["youtube", "status"] });
    } catch (error) {
      setResult({ tone: "bad", text: t("settings.youtube.cookiesFailed", { error: getErrorMessage(error) }) });
    }
    setBusy(false);
  };

  const upload = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) void run(async () => api.uploadYoutubeCookies(await file.text()), t("settings.youtube.cookiesSaved"));
  };

  const remove = async () => {
    const ok = await confirm({
      title: t("settings.youtube.cookiesRemoveTitle"),
      message: t("settings.youtube.cookiesRemoveMessage"),
      confirmLabel: t("settings.youtube.cookiesRemove"),
      danger: true,
    });
    if (ok) void run(api.removeYoutubeCookies, t("settings.youtube.cookiesRemoved"));
  };

  const state: StatusState = present
    ? {
        tone: "ok",
        text: t("settings.youtube.cookiesPresent", {
          date: updatedAt ? new Date(updatedAt).toLocaleDateString(i18n.language, { dateStyle: "medium" }) : "",
        }),
      }
    : { tone: "off", text: t("settings.youtube.cookiesAbsent") };

  return (
    <div className="space-y-2" role="group" aria-labelledby={labelId}>
      <span id={labelId} className={FORM_LABEL_CLS}>
        {t("settings.youtube.cookies")} <span className="font-normal text-faint">{t("settings.youtube.optional")}</span>
      </span>
      <div className="flex flex-wrap items-center gap-2">
        <input ref={fileRef} type="file" accept=".txt,text/plain" className="hidden" onChange={upload} />
        <ActionButton
          variant="ghost"
          size="sm"
          onClick={() => fileRef.current?.click()}
          busy={busy}
          disabled={present === undefined}
        >
          {present ? t("settings.youtube.cookiesReplace") : t("settings.youtube.cookiesUpload")}
        </ActionButton>
        {present && (
          <button
            type="button"
            onClick={() => void remove()}
            disabled={busy}
            className="min-h-touch rounded-sm px-3 text-xs font-medium text-danger hover:bg-danger-soft disabled:opacity-50"
          >
            {t("settings.youtube.cookiesRemove")}
          </button>
        )}
      </div>
      <StatusLine state={result ?? state} />
      <p className="text-xs leading-5 text-faint">{t("settings.youtube.cookiesHint")}</p>
    </div>
  );
}
