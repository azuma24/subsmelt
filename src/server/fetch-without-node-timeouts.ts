import { Agent } from "undici";

/**
 * Node's fetch gives up on its own after 300 s without response headers, and
 * after 300 s between body chunks, whatever timeout the user configured. An
 * LLM reply or a Whisper run can be silent for longer than that, so these
 * limits are switched off here. Use this only for a request whose caller
 * bounds the whole exchange, headers and body, with its own deadline.
 */
const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });

/** Resolves `globalThis.fetch` per call, so a test that replaces it is still served. */
export const fetchWithoutNodeTimeouts: typeof fetch = (input, init) =>
  globalThis.fetch(input, { ...init, dispatcher } as RequestInit);
