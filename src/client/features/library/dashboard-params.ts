/** The home page's views. The Jobs view is the main one; it also lists files with no job yet. */
export const DASHBOARD_VIEWS = ["jobs", "transcriptions"] as const;
export type DashboardView = (typeof DASHBOARD_VIEWS)[number];

/**
 * The Jobs view's status filter: job statuses, the kinds of file rows that
 * have no job yet (see file-rows.ts), and the queue: translating and pending
 * jobs together, in the order they run.
 */
export const JOB_STATUS_FILTERS = [
  "all",
  "needsTranscription",
  "notQueued",
  "manual",
  "queue",
  "done",
  "error",
  "skipped",
] as const;
export type JobStatusFilter = (typeof JOB_STATUS_FILTERS)[number];

/** How the Jobs view lists its rows: one per job, or one per Library file with its language chips. */
export const ROW_LAYOUTS = ["jobs", "files"] as const;
export type RowLayout = (typeof ROW_LAYOUTS)[number];

export const FILE_SORTS = ["name-asc", "name-desc", "date-desc", "date-asc"] as const;
export type FileSort = (typeof FILE_SORTS)[number];

/** The home page's state, kept in the URL so a view or status can be linked and survives reload. */
export interface DashboardParams {
  view: DashboardView;
  /** The status filter someone chose, or null when none was: then the page opens where the work is (openingStatus). */
  status: JobStatusFilter | null;
  rows: RowLayout;
  sort: FileSort;
  /** The folder shown, media-relative ("AnKor/Tutorials"), with its subfolders; empty for the whole library. */
  folder: string;
}

export const DEFAULT_DASHBOARD_PARAMS: Readonly<DashboardParams> = {
  view: "jobs",
  status: null,
  rows: "jobs",
  sort: "name-asc",
  folder: "",
};

// Links from before the Files view was merged into Jobs: `?filter=` named a
// Files status chip. Each maps to the Jobs status that shows the same work.
const LEGACY_FILTER_STATUS: Record<string, JobStatusFilter> = {
  needsTranscription: "needsTranscription",
  missingLanguage: "notQueued",
  error: "error",
  inProgress: "queue",
  done: "done",
};

// Links from before Pending and Translating merged into the Queue.
const LEGACY_STATUS: Record<string, JobStatusFilter> = { pending: "queue", translating: "queue" };

function chosenStatus(value: string | null): JobStatusFilter | null {
  return JOB_STATUS_FILTERS.find((candidate) => candidate === value) ?? null;
}

/** With no filter chosen, the Library opens on the Queue while anything is translating or waiting, else on All. */
export function openingStatus(chosen: JobStatusFilter | null, queuedJobs: number): JobStatusFilter {
  return chosen ?? (queuedJobs > 0 ? "queue" : "all");
}

function oneOf<T extends string>(allowed: readonly T[], value: string | null, fallback: T): T {
  return allowed.find((candidate) => candidate === value) ?? fallback;
}

export function parseDashboardParams(search: URLSearchParams): DashboardParams {
  const legacy = LEGACY_FILTER_STATUS[search.get("filter") ?? ""];
  const folder = search.get("folder")?.replace(/^\/+|\/+$/g, "") ?? "";
  return {
    view: oneOf(DASHBOARD_VIEWS, search.get("view"), DEFAULT_DASHBOARD_PARAMS.view),
    status: chosenStatus(LEGACY_STATUS[search.get("status") ?? ""] ?? search.get("status")) ?? legacy ?? null,
    // view=files is a link from before Files became a row layout of the Jobs view.
    rows: oneOf(ROW_LAYOUTS, search.get("rows") ?? (search.get("view") === "files" ? "files" : null), "jobs"),
    sort: oneOf(FILE_SORTS, search.get("sort"), DEFAULT_DASHBOARD_PARAMS.sort),
    // Older links can spell the whole library as `folder=all`.
    folder: folder === "all" && search.get("folderScope") !== "path" ? "" : folder,
  };
}

/** Search params for the given state, defaults omitted so the plain page stays at "/". */
export function dashboardSearchParams(params: Partial<DashboardParams>): URLSearchParams {
  const search = new URLSearchParams();
  for (const key of ["view", "status", "rows", "sort", "folder"] as const) {
    const value = params[key];
    if (value !== undefined && value !== null && value !== DEFAULT_DASHBOARD_PARAMS[key]) search.set(key, value);
  }
  if (params.folder === "all") search.set("folderScope", "path");
  return search;
}

export function dashboardHref(params: Partial<DashboardParams>): string {
  const search = dashboardSearchParams(params).toString();
  return search ? `/?${search}` : "/";
}
