/** The outcome of reading untrusted input: the value, or why it was refused. */
export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };
