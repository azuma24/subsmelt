/**
 * The client's data layer, in one import:
 *   media      useIsMobile
 *   queries    one React Query hook per API read
 *   sse        the shared EventSource and what each event invalidates or patches
 *   mutations  invalidation helpers and the model-download flow
 *   load-state what a screen may say about a query: loading, failed or ready
 * useJobActions stays a direct import: it is a feature hook, not data plumbing.
 */
export * from "./media";
export * from "./queries";
export * from "./sse";
export * from "./mutations";
export * from "./load-state";
