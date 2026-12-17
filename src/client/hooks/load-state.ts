import { useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";

/** What a screen may truthfully say about one query's data. */
export type LoadState =
  | { kind: "loading" }
  | { kind: "failed"; error: Error }
  /**
   * error: why the last refetch over the data failed; null when it worked.
   * placeholder: the data shown is an earlier key's, kept while this key loads.
   */
  | { kind: "ready"; error: Error | null; placeholder: boolean };

/**
 * React Query puts a query that has no data back to pending, its error
 * cleared, on every refetch. Read as is, a load that keeps failing flips
 * between its error and a skeleton on each poll or Retry. The last error
 * stays shown until a fetch brings data.
 */
export function useLoadState(query: UseQueryResult<unknown>): LoadState {
  const [lastError, setLastError] = useState<Error | null>(null);
  if (query.error && query.error !== lastError) setLastError(query.error);
  return loadStateOf(query, lastError);
}

/** The state of `query`, given the last error it showed. */
export function loadStateOf(query: UseQueryResult<unknown>, lastError: Error | null): LoadState {
  const error = query.error ?? (query.errorUpdateCount > 0 ? lastError : null);
  // An earlier key's rows kept as a placeholder are no answer for a key that has failed.
  const shownData = query.isPlaceholderData && error ? undefined : query.data;
  if (shownData !== undefined) return { kind: "ready", error: query.error, placeholder: query.isPlaceholderData };
  return error ? { kind: "failed", error } : { kind: "loading" };
}
