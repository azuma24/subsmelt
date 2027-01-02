export interface FallbackCandidate {
  origin: "sidecar" | "embedded";
  resolvedLanguage: string | null;
  forced: boolean;
  bitmap: boolean;
  hearingImpaired: boolean;
  cues: number | null;
  /** The language's place in the person's list, smaller first. Equal when they listed none. */
  preference: number;
}

function feedsSomeTask(candidate: FallbackCandidate, targetLanguages: readonly string[]): boolean {
  return targetLanguages.length === 0 || targetLanguages.some((target) => target !== candidate.resolvedLanguage);
}

function usable(candidate: FallbackCandidate, targetLanguages: readonly string[]): boolean {
  return !candidate.forced && !candidate.bitmap && feedsSomeTask(candidate, targetLanguages);
}

function rank(candidate: FallbackCandidate): number[] {
  return [
    candidate.origin === "sidecar" ? 0 : 1,
    candidate.preference,
    candidate.hearingImpaired ? 1 : 0,
    candidate.resolvedLanguage === null ? 1 : 0,
    -(candidate.cues ?? 0),
  ];
}

function compareRanks(a: number[], b: number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

export function bestFallbackSource<T extends FallbackCandidate>(
  candidates: readonly T[],
  targetLanguages: readonly string[],
): T | undefined {
  return candidates
    .filter((candidate) => usable(candidate, targetLanguages))
    .sort((a, b) => compareRanks(rank(a), rank(b)))[0];
}
