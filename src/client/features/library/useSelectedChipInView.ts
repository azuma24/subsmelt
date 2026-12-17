import { useEffect, useRef, type RefObject } from "react";

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

/**
 * Keeps the selected chip of a sideways-scrolling chip row in view. It jumps
 * there on the first render and when the chips around it change (data
 * arriving adds chips), and scrolls smoothly when the person picks another
 * chip. Only the row scrolls, never the page, so a chip row below the fold
 * does not pull the page down on load. The first chip keeps the row at its
 * start, so what sits ahead of the chips (the language filter) stays whole.
 */
export function useSelectedChipInView(selected: string, chipKeys: string): RefObject<HTMLDivElement | null> {
  const rowRef = useRef<HTMLDivElement>(null);
  const lastSelected = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: chipKeys re-runs it when chips arrive before the selected one and push it aside
  useEffect(() => {
    const row = rowRef.current;
    const chip = row?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!row || !chip) return;
    const picked = lastSelected.current !== null && lastSelected.current !== selected;
    lastSelected.current = selected;
    const smooth = picked && !window.matchMedia(REDUCED_MOTION).matches;
    if (chip.previousElementSibling === null) {
      if (row.scrollLeft !== 0) row.scrollTo({ left: 0, behavior: smooth ? "smooth" : "auto" });
      return;
    }
    const style = getComputedStyle(row);
    const rowBox = row.getBoundingClientRect();
    const chipBox = chip.getBoundingClientRect();
    const before = chipBox.left - (rowBox.left + Number.parseFloat(style.paddingLeft));
    const after = chipBox.right - (rowBox.right - Number.parseFloat(style.paddingRight));
    const offset = before < 0 ? before : after > 0 ? after : 0;
    if (offset === 0) return;
    row.scrollBy({ left: offset, behavior: smooth ? "smooth" : "auto" });
  }, [selected, chipKeys]);
  return rowRef;
}
