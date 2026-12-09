import { useVirtualizer } from "@tanstack/react-virtual";
import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import type { CleanupLine } from "../../../shared/transcript-cleanup";
import { WINDOW_THRESHOLD } from "../../ui/PageWindowedList";
import { CleanupChangeRow } from "./CleanupChangeRow";

// A first guess at a row's height in px; each row is measured once it renders.
const ROW_ESTIMATE = 96;
// Rows mounted beyond each edge of the dialog, so a fast scroll does not show blank space.
const OVERSCAN = 12;

interface CleanupChangeListProps {
  lines: readonly CleanupLine[];
  /** The dialog's scrolling body, which a long list windows against. */
  scroller: RefObject<HTMLDivElement | null>;
}

/** The changed cues in order. Past WINDOW_THRESHOLD rows only those in or near view are mounted. */
export function CleanupChangeList({ lines, scroller }: CleanupChangeListProps) {
  if (lines.length > WINDOW_THRESHOLD) return <WindowedRows lines={lines} scroller={scroller} />;
  return (
    <ol>
      {lines.map((line) => (
        <li key={line.index}>
          <CleanupChangeRow line={line} />
        </li>
      ))}
    </ol>
  );
}

function WindowedRows({ lines, scroller }: CleanupChangeListProps) {
  const listRef = useRef<HTMLOListElement>(null);
  // Where the list starts inside the scroller: the summary above it can rewrap.
  const [margin, setMargin] = useState(0);
  useLayoutEffect(() => {
    const offset = listRef.current?.offsetTop ?? 0;
    setMargin((previous) => (previous === offset ? previous : offset));
  });
  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_ESTIMATE,
    getItemKey: (index) => lines[index].index,
    overscan: OVERSCAN,
    scrollMargin: margin,
  });
  return (
    <ol ref={listRef} style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}>
      {virtualizer.getVirtualItems().map((row) => (
        <li
          key={row.key}
          data-index={row.index}
          ref={virtualizer.measureElement}
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            width: "100%",
            transform: `translateY(${row.start - margin}px)`,
          }}
        >
          <CleanupChangeRow line={lines[row.index]} />
        </li>
      ))}
    </ol>
  );
}
