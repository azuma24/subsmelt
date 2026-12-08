import { useVirtualizer } from "@tanstack/react-virtual";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

/** Up to this many items a list renders whole; a longer one mounts only what is near the screen. */
export const WINDOW_THRESHOLD = 200;
// Items mounted beyond each edge of the screen, so a fast scroll does not show blank space.
const OVERSCAN = 12;

interface PageWindowedListProps<T> {
  items: readonly T[];
  itemKey: (item: T) => string | number;
  renderItem: (item: T) => ReactNode;
  /** A first guess at an item's height in px; each item is measured once it renders. */
  estimateSize: number;
  /** Space below each item in px, for stacked cards. */
  gap?: number;
  /** The list's element: "ul" when each item is an <li>. */
  as?: "div" | "ul";
  className?: string;
}

/**
 * A list that scrolls with the page (the app's <main>) and, past
 * WINDOW_THRESHOLD items, mounts only the items in or near view. A folder of
 * 1,500 files then costs the same as one of 50.
 */
export function PageWindowedList<T>(props: PageWindowedListProps<T>) {
  if (props.items.length > WINDOW_THRESHOLD) return <WindowedItems {...props} />;
  const { items, itemKey, renderItem, gap = 0, as: List = "div", className } = props;
  const Item = List === "ul" ? "li" : "div";
  return (
    <List className={className}>
      {items.map((item) => (
        <Item key={itemKey(item)} style={gap ? { paddingBottom: gap } : undefined}>
          {renderItem(item)}
        </Item>
      ))}
    </List>
  );
}

/** The page's scroller: the app's <main>, else the document. */
function pageScroller(element: HTMLElement): HTMLElement {
  return element.closest("main") ?? (document.scrollingElement as HTMLElement);
}

function WindowedItems<T>({
  items,
  itemKey,
  renderItem,
  estimateSize,
  gap = 0,
  as: List = "div",
  className,
}: PageWindowedListProps<T>) {
  const Item = List === "ul" ? "li" : "div";
  const listRef = useRef<HTMLDivElement & HTMLUListElement>(null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  // How far down the page the list starts: what sits above it (filters, chips) can change height.
  const [scrollMargin, setScrollMargin] = useState(0);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const page = pageScroller(list);
    setScroller(page);
    const measure = () =>
      setScrollMargin(list.getBoundingClientRect().top - page.getBoundingClientRect().top + page.scrollTop);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(page);
    for (const child of Array.from(page.children)) observer.observe(child);
    return () => observer.disconnect();
  }, []);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller,
    estimateSize: () => estimateSize + gap,
    getItemKey: (index) => itemKey(items[index]),
    overscan: OVERSCAN,
    scrollMargin,
  });

  return (
    <List
      ref={listRef}
      className={className}
      style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}
    >
      {virtualizer.getVirtualItems().map((virtual) => {
        const item = items[virtual.index];
        return (
          <Item
            key={virtual.key}
            data-index={virtual.index}
            ref={virtualizer.measureElement}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              paddingBottom: gap || undefined,
              transform: `translateY(${virtual.start - scrollMargin}px)`,
            }}
          >
            {renderItem(item)}
          </Item>
        );
      })}
    </List>
  );
}
