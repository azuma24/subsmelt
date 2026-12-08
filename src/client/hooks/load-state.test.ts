import assert from "node:assert/strict";
import { test } from "node:test";
import type { UseQueryResult } from "@tanstack/react-query";
import { loadStateOf } from "./load-state";

const query = (fields: Partial<UseQueryResult<unknown>>) =>
  ({
    data: undefined,
    error: null,
    errorUpdateCount: 0,
    isPlaceholderData: false,
    ...fields,
  }) as UseQueryResult<unknown>;
const failed = new Error("HTTP 500");

test("a new filter whose request keeps failing shows its error, not the previous filter's rows", () => {
  const refetching = query({ data: ["old filter's rows"], isPlaceholderData: true, errorUpdateCount: 1 });
  assert.deepEqual(loadStateOf(refetching, failed), { kind: "failed", error: failed });
});

test("a new filter still loading keeps the previous rows as a placeholder", () => {
  const loading = query({ data: ["old filter's rows"], isPlaceholderData: true });
  assert.deepEqual(loadStateOf(loading, null), { kind: "ready", error: null, placeholder: true });
});

test("loaded data whose refresh failed stays on screen with the refresh error", () => {
  const stale = query({ data: ["rows"], error: failed, errorUpdateCount: 1 });
  assert.deepEqual(loadStateOf(stale, failed), { kind: "ready", error: failed, placeholder: false });
});

test("a first load that keeps failing stays failed between retries", () => {
  assert.deepEqual(loadStateOf(query({ errorUpdateCount: 2 }), failed), { kind: "failed", error: failed });
  assert.deepEqual(loadStateOf(query({}), null), { kind: "loading" });
});
