import { expect, type Page } from "@playwright/test";

/** Marks the block a page exists to show: its list, or its first content block. */
export const PRIMARY_CONTENT = "primary-content";
/**
 * Marks each content row of a list whose block opens with something else, such
 * as a group heading. The fold check measures the first marked row, not the block.
 */
export const CONTENT_ROW = "data-row";
/** The minimum touch target. */
const TOUCH_PX = 44;

const INTERACTIVE =
  "button, a[href], input:not([type=hidden]), select, textarea, summary, [role=button], [role=tab], [role=link], [role=checkbox], [role=switch], [role=menuitem], [role=option]";

interface LayoutProbe {
  interactive: string;
  primary: string;
  row: string;
  touch: number;
}

export interface LayoutDefects {
  overflow: string[];
  collisions: string[];
  cutText: string[];
  firstRow: string | null;
  /** How far above the fold the first row's first line ends; negative below it. */
  firstRowClearance: number | null;
  smallTargets: string[];
}

/**
 * Runs in the page. Every check reads the rendered boxes, so it holds for any
 * page without knowing its markup. Offenders come back as short descriptions.
 */
function probeLayout({ interactive, primary, row, touch }: LayoutProbe): LayoutDefects {
  const TOLERANCE = 1;
  const FAR = 1e6;
  type Box = { left: number; top: number; right: number; bottom: number };
  type Span = { start: number; end: number };

  const describe = (element: Element) => {
    const label =
      element.getAttribute("aria-label") ??
      ((element as HTMLElement).innerText ?? element.textContent)?.trim().replace(/\s+/g, " ") ??
      element.getAttribute("placeholder") ??
      "";
    const testId = element.closest("[data-testid]")?.getAttribute("data-testid");
    return `<${element.tagName.toLowerCase()}> "${label.slice(0, 60)}"${testId ? ` in [${testId}]` : ""}`;
  };
  const boxOf = (r: DOMRect | Box): Box => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
  const intersect = (a: Box, b: Box): Box => ({
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  });
  const area = (b: Box) => Math.max(0, b.right - b.left) * Math.max(0, b.bottom - b.top);
  const overlaps = (a: Box, b: Box) =>
    Math.min(a.right, b.right) - Math.max(a.left, b.left) > TOLERANCE &&
    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > TOLERANCE;

  const clipsX = (style: CSSStyleDeclaration) => style.overflowX !== "visible";
  const clipsY = (style: CSSStyleDeclaration) => style.overflowY !== "visible";
  const scrolls = (value: string) => value === "auto" || value === "scroll";
  const isRoot = (element: Element) => element === document.documentElement || element === document.body;
  /** A row its author made scroll sideways on purpose, such as a tab strip. Its overflow is not a defect. */
  const isStrip = (element: Element, style: CSSStyleDeclaration) =>
    scrolls(style.overflowX) && element.hasAttribute("data-scroll-strip");
  /** The padding box, which is what an element's overflow clips to. */
  const clientBox = (node: Element): Box => {
    const r = node.getBoundingClientRect();
    const left = r.left + node.clientLeft;
    const top = r.top + node.clientTop;
    return { left, top, right: left + node.clientWidth, bottom: top + node.clientHeight };
  };

  const hidden = (element: Element) => {
    if (element.closest("[inert]")) return true;
    if (!(element as HTMLElement).checkVisibility?.({ opacityProperty: true, visibilityProperty: true })) return true;
    const rect = element.getBoundingClientRect();
    return rect.width < 2 || rect.height < 2;
  };

  /**
   * Where a text node's glyphs paint, line by line. A text box spans the font's
   * whole ascent and descent, which tight leading lets overlap the next line or
   * a fixed height trim, though no glyph reaches it.
   */
  const pen = document.createElement("canvas").getContext("2d") as CanvasRenderingContext2D;
  const inkOf = (node: Text, style: CSSStyleDeclaration, lines: Box[]): Box[] => {
    pen.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const text = node.data.trim();
    const m = pen.measureText(style.textTransform === "uppercase" ? text.toUpperCase() : text);
    return lines.map((line) => {
      const baseline = line.top + m.fontBoundingBoxAscent;
      return {
        left: line.left,
        right: line.right,
        top: baseline - m.actualBoundingBoxAscent,
        bottom: baseline + m.actualBoundingBoxDescent,
      };
    });
  };
  const textLines = (node: Node): Box[] => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0).map(boxOf);
  };
  /** The element whose overflow clips `node` first, going up from it. */
  const clipperOf = (node: Node) => {
    for (let parent = node.parentElement; parent && !isRoot(parent); parent = parent.parentElement)
      if (clipsX(getComputedStyle(parent))) return parent;
    return null;
  };

  /**
   * Where an element can paint. `region` stops at the scroller it moves with:
   * what that scroller hides is reachable by scrolling, so it does not clip.
   * `painted` goes on through every scroller, so it is what shows right now.
   * Text is also clipped by its own element (a truncated line); a control's
   * own border box is not.
   */
  const paintRegion = (element: Element, clipsOwnContent: boolean) => {
    let region: Box = { left: -FAR, top: -FAR, right: FAR, bottom: FAR };
    let painted: Box = region;
    let scroller: Element | null = null;
    for (
      let node = clipsOwnContent ? element : element.parentElement;
      node && !isRoot(node);
      node = node.parentElement
    ) {
      const style = getComputedStyle(node);
      if (style.position === "fixed") break;
      if (!clipsX(style) && !clipsY(style)) continue;
      const box = clientBox(node);
      const clip = {
        left: clipsX(style) ? box.left : -FAR,
        right: clipsX(style) ? box.right : FAR,
        top: clipsY(style) ? box.top : -FAR,
        bottom: clipsY(style) ? box.bottom : FAR,
      };
      painted = intersect(painted, clip);
      if (scroller) continue;
      if (scrolls(style.overflowX) || scrolls(style.overflowY)) scroller = node;
      else region = intersect(region, clip);
    }
    const visible = (b: Box) => b.right - b.left >= 2 && b.bottom - b.top >= 2;
    return {
      region: visible(region) ? region : null,
      painted: visible(painted) ? painted : null,
      scroller: scroller ?? document.documentElement,
    };
  };

  /** What is drawn over the page on purpose: a pinned bar, a dialog, a popover, or a block marked data-layered. */
  const layerOf = (element: Element): Element => {
    for (let node: Element | null = element; node && !isRoot(node); node = node.parentElement) {
      const style = getComputedStyle(node);
      if (
        style.position === "fixed" ||
        style.position === "sticky" ||
        node.tagName === "DIALOG" ||
        node.matches(":popover-open") ||
        node.hasAttribute("data-layered")
      )
        return node;
    }
    return document.documentElement;
  };

  const elements = [...document.querySelectorAll<HTMLElement>(`body *`)];
  const controls = elements.filter((element) => element.matches(interactive) && !hidden(element));
  const overflow = new Set<string>();

  /**
   * How far content sticks out of a clipping element at its sides, and what sticks out. Past the end
   * scrollWidth counts it; before the start, as in a right-aligned row, it can never be scrolled to,
   * so only the boxes show it.
   */
  const sidewaysSpill = (element: Element, style: CSSStyleDeclaration) => {
    const box = clientBox(element);
    const rtl = style.direction === "rtl";
    const start = (rtl ? box.right : box.left) - element.scrollLeft;
    const beforeStart = (b: Box) => (rtl ? b.right - start : start - b.left);
    const pastEnd = (b: Box) => (rtl ? box.left - b.left : b.right - box.right);
    const culprits: Node[] = [];
    let before = 0;
    const consider = (node: Node, boxes: Box[]) => {
      const reach = Math.max(...boxes.map(beforeStart));
      if (reach <= TOLERANCE && Math.max(...boxes.map(pastEnd)) <= TOLERANCE) return;
      if (node instanceof Element && (hidden(node) || getComputedStyle(node).position === "fixed")) return;
      if (clipperOf(node) !== element) return;
      before = Math.max(before, reach);
      culprits.push(node);
    };
    for (const child of element.querySelectorAll("*")) consider(child, [boxOf(child.getBoundingClientRect())]);
    for (const node of element.childNodes)
      if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) consider(node, textLines(node));
    const px = Math.max(element.scrollWidth - element.clientWidth, before);
    return px > TOLERANCE ? { px, culprits } : null;
  };
  /**
   * A clip that ends in an ellipsis or a line clamp is deliberate. An ellipsis shows only on a
   * no-wrap block's own inline text, so a flex row or a clipped inline-block is cut without one.
   */
  const ellipsized = (style: CSSStyleDeclaration, culprits: Node[]) => {
    if (style.webkitLineClamp !== "none") return true;
    return (
      style.textOverflow === "ellipsis" &&
      (style.whiteSpace === "nowrap" || style.whiteSpace === "pre") &&
      !/flex|grid/.test(style.display) &&
      culprits.every((node) => !(node instanceof Element) || getComputedStyle(node).display === "inline")
    );
  };

  // 1. Horizontal overflow.
  const root = document.documentElement;
  if (root.scrollWidth > root.clientWidth + TOLERANCE)
    overflow.add(`the document is ${root.scrollWidth}px wide in a ${root.clientWidth}px viewport`);
  for (const element of elements) {
    if (hidden(element) || element.matches("input, textarea, select, progress")) continue;
    const style = getComputedStyle(element);
    if (isStrip(element, style) && element.scrollHeight > element.clientHeight + TOLERANCE)
      overflow.add(
        `${describe(element)} scrolls sideways but also hides ${element.scrollHeight - element.clientHeight}px below`,
      );
    if (!clipsX(style) || isStrip(element, style)) continue;
    const spill = sidewaysSpill(element, style);
    if (!spill || ellipsized(style, spill.culprits)) continue;
    const culprit = spill.culprits.find((node): node is Element => node instanceof Element);
    overflow.add(
      `${describe(element)} scrolls or clips ${Math.round(spill.px)}px sideways${culprit ? `, past ${describe(culprit)}` : ""}`,
    );
  }

  // 2. Clipped controls: an ancestor cuts a control's box, or hides it whole, and scrolling cannot bring it
  // into view. Each axis is walked on its own: a row scrolled out of view below is still checked for a sideways cut.
  const cut = (span: Span, edge: Span) => span.start < edge.start - TOLERANCE || span.end > edge.end + TOLERANCE;
  const outside = (span: Span, edge: Span) => span.end <= edge.start || span.start >= edge.end;
  const clip = (span: Span, edge: Span) => ({
    start: Math.max(span.start, edge.start),
    end: Math.min(span.end, edge.end),
  });
  const position = (r: DOMRect) => `(${Math.round(r.left)}–${Math.round(r.right)}px)`;
  for (const control of controls) {
    const r = control.getBoundingClientRect();
    let x: Span | null = { start: r.left, end: r.right };
    let y: Span | null = { start: r.top, end: r.bottom };
    for (let node = control.parentElement; node && !isRoot(node) && (x || y); node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.position === "fixed") break;
      const box = clientBox(node);
      const edgeX = { start: box.left, end: box.right };
      const edgeY = { start: box.top, end: box.bottom };
      if (isStrip(node, style)) {
        // A strip scrolls sideways only, so each control must fit its height and sit inside its scroll range.
        const start = box.left - node.scrollLeft;
        if (
          cut({ start: r.top, end: r.bottom }, edgeY) ||
          cut({ start: r.left, end: r.right }, { start, end: start + node.scrollWidth })
        )
          overflow.add(`${describe(control)} cannot be scrolled into view in ${describe(node)}`);
        x = x && !outside(x, edgeX) ? clip(x, edgeX) : null;
        y = y && !outside(y, edgeY) ? clip(y, edgeY) : null;
        continue;
      }
      if (x && clipsX(style) && edgeX.end - edgeX.start >= 2) {
        if (outside(x, edgeX)) {
          overflow.add(`${describe(control)} is clipped out of view at the side ${position(r)}`);
          break;
        }
        if (cut(x, edgeX)) {
          overflow.add(`${describe(control)} is cut off at the side ${position(r)}`);
          break;
        }
        x = clip(x, edgeX);
      }
      if (y && clipsY(style) && edgeY.end - edgeY.start >= 2) {
        const scroller = scrolls(style.overflowY);
        if (outside(y, edgeY)) {
          if (!scroller) {
            overflow.add(`${describe(control)} is clipped out of view above or below`);
            break;
          }
          y = null;
        } else if (cut(y, edgeY) && !scroller) {
          overflow.add(`${describe(control)} is cut off at the top or bottom`);
          break;
        } else y = clip(y, edgeY);
      }
    }
  }

  // 3. Text: leaf text runs, controls' labels included, and controls' boxes, each clipped to what can paint.
  type Item = {
    element: Element;
    /** A run of the element's own text, or a control's box. */
    isText: boolean;
    boxes: Box[];
    painted: Box[];
    layer: Element;
    scroller: Element;
    top: number;
    bottom: number;
  };
  const items: Item[] = [];
  const cutText = new Set<string>();
  const pushItem = (element: Element, raw: Box[], isText: boolean) => {
    const { region, painted, scroller } = paintRegion(element, isText);
    if (!region) return [];
    const boxes = raw.map((b) => intersect(b, region)).filter((b) => area(b) > 0);
    if (!boxes.length) return [];
    items.push({
      element,
      isText,
      boxes,
      painted: painted ? raw.map((b) => intersect(b, painted)).filter((b) => area(b) > 0) : [],
      layer: layerOf(element),
      scroller,
      top: Math.min(...boxes.map((b) => b.top)),
      bottom: Math.max(...boxes.map((b) => b.bottom)),
    });
    return boxes;
  };
  /** A fixed height that slices glyphs, or hides lines with no ellipsis to say so. A line clamp is deliberate. */
  const verticalCut = (element: Element, ink: Box[]) => {
    for (let node: Element | null = element; node && !isRoot(node); node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.position === "fixed" || scrolls(style.overflowY) || style.webkitLineClamp !== "none") return null;
      if (!clipsY(style)) continue;
      const edge = clientBox(node);
      if (edge.bottom - edge.top < 2) return null;
      if (ink.some((b) => edge.top - b.top > TOLERANCE || b.bottom - edge.bottom > TOLERANCE)) return node;
    }
    return null;
  };
  for (const control of controls) pushItem(control, [boxOf(control.getBoundingClientRect())], false);
  for (const element of elements) {
    if (hidden(element)) continue;
    const textNodes = [...element.childNodes].filter(
      (n): n is Text => n.nodeType === Node.TEXT_NODE && Boolean(n.textContent?.trim()),
    );
    if (!textNodes.length) continue;
    const style = getComputedStyle(element);
    const ink = textNodes.flatMap((node) => inkOf(node, style, textLines(node)));
    const boxes = pushItem(element, ink, true);
    const clipper = verticalCut(element, ink);
    if (clipper) cutText.add(`${describe(element)} is cut off at the top or bottom by ${describe(clipper)}`);
    const owner = element.closest(interactive);
    if (owner && !hidden(owner)) {
      const edge = owner.getBoundingClientRect();
      if (boxes.some((b) => b.left < edge.left - TOLERANCE || b.right > edge.right + TOLERANCE))
        overflow.add(`${describe(owner)} has a label wider than itself ${position(edge)}`);
    }
  }
  /**
   * Pairs that share space by design: a control and the text inside it, and a field and its own
   * label floated over it. Text over its parent's own text, such as a badge, is not one of them.
   */
  const sharesSpace = (a: Item, b: Item) => {
    const [box, text] = a.isText ? [b, a] : [a, b];
    if (box.isText) return false;
    if (box.element.contains(text.element) || text.element.contains(box.element)) return true;
    const label = text.element.closest("label");
    return Boolean(label && (label.contains(box.element) || (label.htmlFor && label.htmlFor === box.element.id)));
  };
  items.sort((a, b) => a.top - b.top);
  const collisions = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    for (let j = i + 1; j < items.length && items[j].top < a.bottom - TOLERANCE; j++) {
      const b = items[j];
      if (a.layer !== b.layer || sharesSpace(a, b)) continue;
      // Across scrollers only what shows now can collide; within one, positions move together.
      const [boxesA, boxesB] = a.scroller === b.scroller ? [a.boxes, b.boxes] : [a.painted, b.painted];
      if (boxesA.some((x) => boxesB.some((y) => overlaps(x, y))))
        collisions.add(`${describe(a.element)} overlaps ${describe(b.element)}`);
    }
  }

  // 4. The fold: the viewport, less any bar pinned across its bottom. The first row is the first marked
  // content row, or else the primary block, and its first line of text must show whole above the fold.
  let fold = window.innerHeight;
  for (const element of elements) {
    const style = getComputedStyle(element);
    if (style.position !== "fixed" && style.position !== "sticky") continue;
    const r = element.getBoundingClientRect();
    if (r.bottom >= window.innerHeight - TOLERANCE && r.width >= window.innerWidth * 0.9 && r.top > 0)
      fold = Math.min(fold, r.top);
  }
  const primaryBlock = document.querySelector(`[data-testid="${primary}"]`);
  const firstRowElement = primaryBlock?.querySelector(`[${row}]`) ?? primaryBlock;
  let firstRow: string | null = null;
  let firstRowClearance: number | null = null;
  if (!firstRowElement) firstRow = `no [data-testid="${primary}"] on the page`;
  else {
    /** A list that scrolls inside the row, such as a log that follows its newest line, shows its own first line. */
    const scrolledAway = (node: Node, b: Box) => {
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (scrolls(getComputedStyle(parent).overflowY)) {
          const edge = clientBox(parent);
          if (b.bottom <= edge.top || b.top >= edge.bottom) return true;
        }
        if (parent === firstRowElement) return false;
      }
      return false;
    };
    const walker = document.createTreeWalker(firstRowElement, NodeFilter.SHOW_TEXT);
    let line: Box | undefined;
    for (let node = walker.nextNode(); node && !line; node = walker.nextNode())
      if (node.textContent?.trim() && node.parentElement && !hidden(node.parentElement))
        line = textLines(node).find((b) => !scrolledAway(node, b));
    if (line) firstRowClearance = Math.round(fold - line.bottom);
    if (!line) firstRow = `${describe(firstRowElement)}, the first row, shows no text`;
    else if (line.top < 0 || line.bottom > fold + TOLERANCE)
      firstRow = `the first row's first line spans ${Math.round(line.top)}–${Math.round(line.bottom)}px, past the fold at ${Math.round(fold)}px`;
  }

  // 5. Touch targets: every control on the page, measured with the label that wraps it. A link inside a
  // sentence is exempt, as WCAG 2.5.8 allows.
  const inSentence = (control: Element) =>
    control.matches("a") &&
    getComputedStyle(control).display === "inline" &&
    [...(control.parentElement?.childNodes ?? [])].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim());
  const smallTargets: string[] = [];
  for (const control of controls) {
    if (inSentence(control)) continue;
    const target = control.closest("label") ?? control;
    const r = target.getBoundingClientRect();
    if (r.height < touch - TOLERANCE) smallTargets.push(`${describe(control)} is ${Math.round(r.height)}px tall`);
  }

  return {
    overflow: [...overflow],
    collisions: [...collisions],
    cutText: [...cutText],
    firstRow,
    firstRowClearance,
    smallTargets,
  };
}

/** Reads the rendered page and returns every layout defect the checks find, by kind. */
export function findLayoutDefects(page: Page): Promise<LayoutDefects> {
  return page.evaluate(probeLayout, {
    interactive: INTERACTIVE,
    primary: PRIMARY_CONTENT,
    row: CONTENT_ROW,
    touch: TOUCH_PX,
  });
}

/**
 * Asserts a page looks deliberate at its current size: nothing clipped, no
 * text drawn over other text or sliced by a fixed height, the primary content
 * starting above the fold (unless the test opened something above it on
 * purpose) and, when asked, every control at least a touch target tall. Each
 * check reports on its own, so one failure does not hide the others.
 */
export async function expectDeliberateLayout(
  page: Page,
  { touchTargets, firstRow = true }: { touchTargets: boolean; firstRow?: boolean },
) {
  const found = await findLayoutDefects(page);
  expect.soft(found.overflow, "nothing clipped or overflowing sideways").toEqual([]);
  expect.soft(found.collisions, "no overlapping text").toEqual([]);
  expect.soft(found.cutText, "no text cut off by a fixed height").toEqual([]);
  if (firstRow) expect.soft(found.firstRow, "first content row above the fold").toBeNull();
  if (touchTargets) expect.soft(found.smallTargets, `controls at least ${TOUCH_PX}px tall`).toEqual([]);
}
