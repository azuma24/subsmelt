export const MAX_LOG_LIMIT = 500;
export const MAX_LOG_OFFSET = 1_000_000;

export function parseBoundedNonNegativeInt(value: unknown, fallback: number, max: number): number {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) return fallback;
  return Math.min(parsed, max);
}

export function parsePositiveInteger(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function parsePositiveIntegerArray(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  const parsed = value.map(parsePositiveInteger);
  if (parsed.some((item) => item === null)) return null;
  return Array.from(new Set(parsed as number[]));
}

/**
 * Language names end up inside the LLM system prompt: cap length and strip
 * control characters and template-ish braces so request input can't
 * restructure the prompt.
 */
export function sanitizeLanguageName(value: string): string {
  return value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[{}<>]/g, "")
    .trim()
    .slice(0, 60);
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * A task's output_pattern is composed into an output path inside MEDIA_DIR
 * (path.join of the media folder and the substituted pattern), so `..`, an
 * absolute prefix or a backslash would escape the media folder when the queue
 * writes the translation.
 */
export function validateOutputPattern(pattern: string): Parsed<string> {
  const value = pattern.trim() || "{{name}}.{{lang_code}}.srt";
  if (value.includes("..") || value.startsWith("/") || value.includes("\\")) {
    return { ok: false, error: "output_pattern must stay inside the media folder" };
  }
  return { ok: true, value };
}

export type TaskUpdate = Partial<{
  source_lang: string;
  target_lang: string;
  output_pattern: string;
  lang_code: string;
  enabled: 0 | 1;
  prompt_override: string;
}>;

const TASK_TEXT_FIELDS = ["source_lang", "target_lang", "output_pattern", "lang_code", "prompt_override"] as const;
// Same requirement POST /api/tasks enforces on create.
const REQUIRED_TASK_FIELDS: ReadonlySet<string> = new Set(["target_lang", "lang_code"]);

/**
 * Body of PUT /api/tasks/:id. Clients send the whole task back, so keys outside
 * the editable set (id, created_at) are dropped; an editable key of the wrong
 * type is an error.
 */
export function parseTaskUpdate(body: unknown): Parsed<TaskUpdate> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }
  const input = body as Record<string, unknown>;
  const update: TaskUpdate = {};
  for (const field of TASK_TEXT_FIELDS) {
    const value = input[field];
    if (value === undefined) continue;
    if (typeof value !== "string") return { ok: false, error: `${field} must be a string` };
    if (!value && REQUIRED_TASK_FIELDS.has(field)) return { ok: false, error: `${field} must not be empty` };
    if (field === "output_pattern") {
      const pattern = validateOutputPattern(value);
      if (!pattern.ok) return { ok: false, error: pattern.error };
      update[field] = pattern.value;
      continue;
    }
    update[field] = value;
  }
  if (input.enabled !== undefined) {
    if (input.enabled !== 0 && input.enabled !== 1) return { ok: false, error: "enabled must be 0 or 1" };
    update.enabled = input.enabled;
  }
  return { ok: true, value: update };
}

export type LogsQuery = {
  level?: string;
  category?: string;
  jobId?: number;
  from?: string;
  to?: string;
  pattern?: string;
  limit: number;
  offset: number;
};

const LOGS_QUERY_KEYS = ["level", "category", "job_id", "from", "to", "pattern", "limit", "offset"] as const;

/** An ISO timestamp in the form the logs table stores, or undefined when absent. */
function parseLogTime(value: string | undefined, key: string): Parsed<string | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  const ms = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(ms)) {
    return { ok: false, error: `${key} must be an ISO timestamp` };
  }
  return { ok: true, value: new Date(ms).toISOString() };
}

/** Query of GET /api/logs. Repeated keys (`level[]=a&level[]=b`) arrive as arrays. */
export function parseLogsQuery(query: Record<string, unknown>): Parsed<LogsQuery> {
  for (const key of LOGS_QUERY_KEYS) {
    const value = query[key];
    if (value !== undefined && typeof value !== "string") {
      return { ok: false, error: `${key} must be a single value` };
    }
  }
  const { level, category, job_id, from, to, pattern, limit, offset } = query as Partial<
    Record<(typeof LOGS_QUERY_KEYS)[number], string>
  >;
  const parsedFrom = parseLogTime(from, "from");
  if (!parsedFrom.ok) return parsedFrom;
  const parsedTo = parseLogTime(to, "to");
  if (!parsedTo.ok) return parsedTo;
  const parsedJobId = job_id === undefined ? NaN : parseInt(job_id, 10);
  return {
    ok: true,
    value: {
      level,
      category,
      jobId: Number.isFinite(parsedJobId) ? parsedJobId : undefined,
      from: parsedFrom.value,
      to: parsedTo.value,
      pattern: pattern || undefined,
      limit: parseBoundedNonNegativeInt(limit, 100, MAX_LOG_LIMIT),
      offset: parseBoundedNonNegativeInt(offset, 0, MAX_LOG_OFFSET),
    },
  };
}

/**
 * Why a setting's new value is refused, or null. The ranges and kinds live in
 * src/shared/settings.ts; the Settings inputs carry the same min/max.
 */
export { settingError } from "../../shared/settings.js";
