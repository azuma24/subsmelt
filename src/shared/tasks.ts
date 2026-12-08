/** A translation task: one target language with its output naming. */
export interface TranslationTask {
  id: number;
  source_lang: string;
  target_lang: string;
  output_pattern: string;
  lang_code: string;
  /** Codes this task wrote before it moved to the standard one; outputs named with them still count. */
  former_lang_codes?: string[];
  enabled: number;
  /**
   * Set when the upgrade to the task tables recreated this task for jobs that
   * named it but could not tell its language. It translates nothing until an
   * edit gives it a language.
   */
  restored?: 1;
  prompt_override: string;
  created_at: string;
}

/**
 * The languages a task can be added for, as the Languages page offers them.
 * Standard codes: three letters (ISO 639-2). Traditional Chinese is chi here;
 * the server writes whichever script the user prefers as chi and the other as
 * chs or cht.
 */
export const TASK_PRESETS = [
  { label: "English", target_lang: "English", lang_code: "eng", output_pattern: "{{name}}.{{lang_code}}.srt" },
  {
    label: "繁體中文",
    target_lang: "Traditional Chinese (Taiwan)",
    lang_code: "chi",
    output_pattern: "{{name}}.{{lang_code}}.srt",
  },
  { label: "日本語", target_lang: "Japanese", lang_code: "jpn", output_pattern: "{{name}}.{{lang_code}}.srt" },
  { label: "한국어", target_lang: "Korean", lang_code: "kor", output_pattern: "{{name}}.{{lang_code}}.srt" },
  { label: "Español", target_lang: "Spanish", lang_code: "spa", output_pattern: "{{name}}.{{lang_code}}.srt" },
  { label: "Français", target_lang: "French", lang_code: "fra", output_pattern: "{{name}}.{{lang_code}}.srt" },
  { label: "Deutsch", target_lang: "German", lang_code: "deu", output_pattern: "{{name}}.{{lang_code}}.srt" },
  { label: "Português", target_lang: "Portuguese", lang_code: "por", output_pattern: "{{name}}.{{lang_code}}.srt" },
  {
    label: "简体中文",
    target_lang: "Simplified Chinese",
    lang_code: "chs",
    output_pattern: "{{name}}.{{lang_code}}.srt",
  },
  { label: "Русский", target_lang: "Russian", lang_code: "rus", output_pattern: "{{name}}.{{lang_code}}.srt" },
  { label: "العربية", target_lang: "Arabic", lang_code: "ara", output_pattern: "{{name}}.{{lang_code}}.srt" },
  { label: "ไทย", target_lang: "Thai", lang_code: "tha", output_pattern: "{{name}}.{{lang_code}}.srt" },
  { label: "Tiếng Việt", target_lang: "Vietnamese", lang_code: "vie", output_pattern: "{{name}}.{{lang_code}}.srt" },
  {
    label: "Bahasa Indonesia",
    target_lang: "Indonesian",
    lang_code: "ind",
    output_pattern: "{{name}}.{{lang_code}}.srt",
  },
  { label: "Nederlands", target_lang: "Dutch", lang_code: "nld", output_pattern: "{{name}}.{{lang_code}}.srt" },
  { label: "Polski", target_lang: "Polish", lang_code: "pol", output_pattern: "{{name}}.{{lang_code}}.srt" },
  { label: "Türkçe", target_lang: "Turkish", lang_code: "tur", output_pattern: "{{name}}.{{lang_code}}.srt" },
  { label: "हिन्दी", target_lang: "Hindi", lang_code: "hin", output_pattern: "{{name}}.{{lang_code}}.srt" },
  { label: "Українська", target_lang: "Ukrainian", lang_code: "ukr", output_pattern: "{{name}}.{{lang_code}}.srt" },
  { label: "Svenska", target_lang: "Swedish", lang_code: "swe", output_pattern: "{{name}}.{{lang_code}}.srt" },
] as const;
