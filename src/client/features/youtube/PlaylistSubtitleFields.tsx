import { useMemo } from "react";
import { CAPTION_SOURCES, type PlaylistInput } from "../../../shared/youtube";
import { useTranslation } from "../../i18n";
import type { Task } from "../../types";
import { FORM_CONTROL_CLS, FORM_LABEL_CLS } from "../../ui/form-classes";
import { Select } from "../../ui/primitives";
import { pickableTasks, RestoredTasksNote } from "../tasks/RestoredTasksNote";
import { playlistLanguages, taskCode } from "./playlist-languages";

export type PlaylistSubtitles = Pick<PlaylistInput, "captions" | "subtitleTaskIds" | "subtitleLanguages">;

const sources = {
  creator_source: { label: "captionsCreator", hint: "creatorHint" },
  prefer_youtube: { label: "captionsPrefer", hint: "preferHint" },
  whisper_only: { label: "captionsWhisper", hint: "whisperHint" },
} as const;

const chip =
  "flex min-h-touch cursor-pointer items-center gap-2 rounded-sm border border-border bg-surface-raised px-3 text-sm text-text has-[:checked]:border-accent has-[:checked]:bg-accent-soft";

export function PlaylistSubtitleFields({
  tasks,
  value,
  onChange,
}: {
  tasks: Task[];
  value: PlaylistSubtitles;
  onChange: (change: Partial<PlaylistSubtitles>) => void;
}) {
  const { t, i18n } = useTranslation();
  const options = useMemo(() => playlistLanguages(i18n.language), [i18n.language]);
  const languages = pickableTasks(tasks);
  const { captions, subtitleTaskIds, subtitleLanguages = [] } = value;
  const offered = new Set([
    ...languages.map(taskCode),
    ...subtitleLanguages.map((lang) => lang.langCode.toLowerCase()),
  ]);
  const addLanguage = (code: string) => {
    const option = options.find((language) => language.langCode === code);
    const next = { langCode: option?.langCode ?? "", targetLang: option?.targetLang ?? "" };
    onChange({ subtitleLanguages: [...subtitleLanguages, next] });
  };

  return (
    <div className="min-w-0 space-y-4">
      <Select
        label={t("youtube.dialog.captionsLabel")}
        value={captions}
        help={t(`youtube.dialog.${sources[captions].hint}`)}
        onChange={(source) => onChange({ captions: source as PlaylistSubtitles["captions"] })}
      >
        {CAPTION_SOURCES.map((source) => (
          <option key={source} value={source}>
            {t(`youtube.dialog.${sources[source].label}`)}
          </option>
        ))}
      </Select>
      <fieldset className="min-w-0 space-y-2">
        <legend className={FORM_LABEL_CLS}>{t("youtube.dialog.subtitlesIn")}</legend>
        <Select ariaLabel={t("youtube.dialog.addLanguage")} value="" onChange={addLanguage}>
          <option value="" disabled>
            {t("youtube.dialog.addLanguage")}
          </option>
          <option value="other">{t("youtube.dialog.customLanguage")}</option>
          {options
            .filter(({ langCode }) => !offered.has(langCode.toLowerCase()))
            .map(({ langCode, label }) => (
              <option key={langCode} value={langCode}>
                {label}
              </option>
            ))}
        </Select>
        <div className="flex flex-wrap gap-2">
          {languages.map((task) => (
            <label key={task.id} className={chip}>
              <input
                type="checkbox"
                className="size-4 accent-accent"
                checked={subtitleTaskIds.includes(task.id)}
                onChange={(event) =>
                  onChange({
                    subtitleTaskIds: event.target.checked
                      ? [...subtitleTaskIds, task.id]
                      : subtitleTaskIds.filter((id) => id !== task.id),
                  })
                }
              />
              {task.target_lang}
            </label>
          ))}
          {subtitleLanguages.map((language, index) => {
            const remove = () => onChange({ subtitleLanguages: subtitleLanguages.filter((_, i) => i !== index) });
            const option = options.find(
              (item) => item.langCode === language.langCode && item.targetLang === language.targetLang,
            );
            if (option)
              return (
                <label key={option.langCode} className={chip}>
                  <input type="checkbox" className="size-4 accent-accent" checked onChange={remove} />
                  {option.label}
                </label>
              );
            const edit = (change: Partial<typeof language>) =>
              onChange({
                subtitleLanguages: subtitleLanguages.map((item, i) => (i === index ? { ...item, ...change } : item)),
              });
            return (
              <div key={index} className="flex w-full flex-wrap items-end gap-2">
                <label className="min-w-32 flex-1 text-xs text-muted">
                  {t("youtube.dialog.languageName")}
                  <input
                    required
                    maxLength={60}
                    value={language.targetLang}
                    className={FORM_CONTROL_CLS}
                    onChange={(e) => edit({ targetLang: e.target.value })}
                  />
                </label>
                <label className="w-32 text-xs text-muted">
                  {t("translation_languages.langCode")}
                  <input
                    required
                    maxLength={35}
                    pattern="[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*"
                    placeholder="yue"
                    value={language.langCode}
                    className={FORM_CONTROL_CLS}
                    onChange={(e) => edit({ langCode: e.target.value })}
                  />
                </label>
                <button type="button" className="min-h-touch text-xs text-accent" onClick={remove}>
                  {t("convert.remove")}
                </button>
              </div>
            );
          })}
        </div>
        <p className="text-xs leading-5 text-muted">
          {t("youtube.dialog.languagesHint", { rerun: t("youtube.actions.rerun") })}
        </p>
        <RestoredTasksNote tasks={tasks} />
      </fieldset>
    </div>
  );
}
