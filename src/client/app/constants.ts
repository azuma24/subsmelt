import type { IconName } from "../ui/Icon";

export const LANGUAGES = [
  { code: "en", label: "English", dir: "ltr" },
  { code: "zh-TW", label: "繁體中文", dir: "ltr" },
  { code: "zh-CN", label: "简体中文", dir: "ltr" },
  { code: "ja", label: "日本語", dir: "ltr" },
  { code: "es", label: "Español", dir: "ltr" },
  { code: "ko", label: "한국어", dir: "ltr" },
  { code: "fr", label: "Français", dir: "ltr" },
  { code: "de", label: "Deutsch", dir: "ltr" },
  { code: "pt-BR", label: "Português (Brasil)", dir: "ltr" },
  { code: "ru", label: "Русский", dir: "ltr" },
] as const;

/** Sidebar sections, rendered in this order. The grouping is data, not JSX:
 *  `operate` is the library with its live queue, `create` holds the tools that
 *  produce new subtitles, and `system` is configuration. That last group is
 *  labelled "System" rather than "Configure" because several locales translate
 *  "Configure" to the same word as the Settings item itself (es
 *  "Configuración", pt "Configurações"), which reads as a duplicate. */
export const NAV_GROUPS = [
  { id: "operate", labelKey: "nav.groupOperate" },
  { id: "create", labelKey: "nav.groupCreate" },
  { id: "system", labelKey: "nav.groupSystem" },
] as const;

export type NavGroupId = (typeof NAV_GROUPS)[number]["id"];

/** Every destination, in order. The phone bottom bar shows all of them, so the
 *  list stays short; the queue lives on the Library page, and Convert,
 *  Languages and Logs are reached from the Library header and Settings. */
export const NAV_ITEMS = [
  { path: "/", labelKey: "nav.library", icon: "library", group: "operate" },
  { path: "/whisper", labelKey: "nav.whisper", icon: "transcribe", group: "create" },
  { path: "/youtube", labelKey: "nav.youtube", icon: "youtube", group: "create" },
  { path: "/settings", labelKey: "nav.settings", icon: "settings", group: "system" },
] as const;

export type NavItem = (typeof NAV_ITEMS)[number];

export const navItemsInGroup = (group: NavGroupId): readonly NavItem[] =>
  NAV_ITEMS.filter((item) => item.group === group);

/** Sub-routes (/settings/logs) keep their parent item active; "/" matches only itself. */
export function isNavActive(item: NavItem, currentPath: string): boolean {
  if (item.path === "/") return currentPath === "/";
  return currentPath === item.path || currentPath.startsWith(`${item.path}/`);
}

export const STATUS_ICON: Record<string, IconName> = {
  done: "done",
  pending: "pending",
  translating: "running",
  error: "error",
  // "Skipped" is actionable, not inert: it means the file was never translated
  // (an existing target subtitle was found). The glyph has to read differently
  // from `pending` and `done` so the badge is not mistaken for either.
  skipped: "skipped",
  new: "new",
};

export const STATUS_LABEL_KEY: Record<string, string> = {
  done: "dashboard.status.done",
  pending: "dashboard.status.pending",
  translating: "dashboard.status.translating",
  error: "dashboard.status.error",
  skipped: "dashboard.status.skipped",
  new: "dashboard.status.new",
};
