export interface ClipboardLike {
  writeText: (text: string) => Promise<void>;
}

export interface CopyTextResult {
  ok: boolean;
  error?: string;
}

/**
 * Browsers offer navigator.clipboard only on HTTPS or localhost, and SubSmelt
 * is usually opened over plain HTTP on a LAN address. There a selected,
 * invisible textarea and the copy command still reach the clipboard.
 */
function copyBySelection(text: string): boolean {
  if (typeof document === "undefined") return false;
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  // iOS Safari zooms into a focused field set smaller than 12pt, and selects a
  // read-only textarea's text only through setSelectionRange.
  Object.assign(area.style, { position: "fixed", top: "0", left: "0", opacity: "0", fontSize: "12pt" });
  document.body.append(area);
  area.select();
  area.setSelectionRange(0, text.length);
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
    focused?.focus();
  }
}

export async function copyText(
  text: string,
  deps: { clipboard?: ClipboardLike; fallback?: (text: string) => boolean } = {
    clipboard: globalThis.navigator?.clipboard,
    fallback: copyBySelection,
  },
): Promise<CopyTextResult> {
  if (!deps.clipboard?.writeText) {
    return deps.fallback?.(text) ? { ok: true } : { ok: false, error: "Clipboard unavailable" };
  }

  try {
    await deps.clipboard.writeText(text);
    return { ok: true };
  } catch (error) {
    if (deps.fallback?.(text)) return { ok: true };
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Clipboard write failed",
    };
  }
}
