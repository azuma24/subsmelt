import { FILE_STATES, type FileState } from "./file-rows";

/** The Library's views: its files, or the transcriptions run on them. */
export const LIBRARY_VIEWS = ["files", "transcriptions"] as const;
export type LibraryView = (typeof LIBRARY_VIEWS)[number];

/**
 * The Library's status filter: every file, the files in one state, or the
 * files whose finished translations have open review flags or quality flags.
 */
export const STATUS_FILTERS = ["all", ...FILE_STATES, "needsLook"] as const;
export type StatusFilter = FileState | "all" | "needsLook";

export const FILE_SORTS = ["name-asc", "name-desc", "date-desc", "date-asc"] as const;
export type FileSort = (typeof FILE_SORTS)[number];
/** The order of a folder nobody has picked a sort in. */
export const DEFAULT_FILE_SORT: FileSort = "name-asc";

/** The Library's state, kept in the URL so a filter or folder can be linked and survives reload. */
export interface DashboardParams {
  view: LibraryView;
  /** The status filter someone chose, or null when none was: then the page opens where the work is (openingStatus). */
  status: StatusFilter | null;
  /** The sort the link names, or null when it names none: then the folder shows the sort last picked in it (folder-sort-memory). */
  sort: FileSort | null;
  /** The folder shown, media-relative ("AnKor/Tutorials"), with its subfolders; empty for the whole library. */
  folder: string;
  /** The target language code the files are shown by ("jpn"), or empty for every language. */
  language: string;
}

export const DEFAULT_DASHBOARD_PARAMS: Readonly<DashboardParams> = {
  view: "files",
  status: null,
  sort: null,
  folder: "",
  language: "",
};

const URL_NAME: Record<keyof DashboardParams, string> = {
  view: "view",
  status: "status",
  sort: "sort",
  folder: "folder",
  language: "lang",
};

// Older links name statuses that became one of today's: `?filter=` from the
// first Files view, Pending and Translating from before the Queue, and
// Skipped, which is a language already translated.
const LEGACY_STATUS: Record<string, StatusFilter> = {
  missingLanguage: "notQueued",
  inProgress: "queue",
  pending: "queue",
  translating: "queue",
  skipped: "done",
};

function chosenStatus(value: string | null): StatusFilter | null {
  if (value === null) return null;
  return STATUS_FILTERS.find((candidate) => candidate === value) ?? LEGACY_STATUS[value] ?? null;
}

/** With no filter chosen, the Library opens on the Queue while anything is translating or waiting, else on All. */
export function openingStatus(chosen: StatusFilter | null, queuedFiles: number): StatusFilter {
  return chosen ?? (queuedFiles > 0 ? "queue" : "all");
}

export function parseDashboardParams(search: URLSearchParams): DashboardParams {
  const folder = search.get("folder")?.replace(/^\/+|\/+$/g, "") ?? "";
  return {
    // Older links name the Jobs view, which became the Files view.
    view: LIBRARY_VIEWS.find((candidate) => candidate === search.get("view")) ?? DEFAULT_DASHBOARD_PARAMS.view,
    status: chosenStatus(search.get("status")) ?? chosenStatus(search.get("filter")),
    sort: FILE_SORTS.find((candidate) => candidate === search.get("sort")) ?? null,
    // Older links can spell the whole library as `folder=all`.
    folder: folder === "all" && search.get("folderScope") !== "path" ? "" : folder,
    language: search.get("lang")?.trim() ?? "",
  };
}

/** Search params for the given state, defaults omitted so the plain page stays at "/". */
export function dashboardSearchParams(params: Partial<DashboardParams>): URLSearchParams {
  const search = new URLSearchParams();
  for (const key of ["view", "status", "sort", "folder", "language"] as const) {
    const value = params[key];
    if (value !== undefined && value !== null && value !== DEFAULT_DASHBOARD_PARAMS[key])
      search.set(URL_NAME[key], value);
  }
  if (params.folder === "all") search.set("folderScope", "path");
  return search;
}

export function dashboardHref(params: Partial<DashboardParams>): string {
  const search = dashboardSearchParams(params).toString();
  return search ? `/?${search}` : "/";
}
