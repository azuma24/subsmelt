/** A line split around the one stretch that differs from the other line. */
export interface ChangedSpan {
  head: string;
  changed: string;
  tail: string;
}

// Scripts written with spaces between words: a change there is widened to whole
// words, so "their" → "they're" marks both words rather than "ir" and "y're".
const SPACED_WORD = /[\p{L}\p{N}'’]/u;
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
const inWord = (char: string | undefined) => char !== undefined && SPACED_WORD.test(char) && !UNSPACED.test(char);

/** Marks what the cleanup changed: the stretch between the longest shared start and end of the two lines. */
export function changedSpans(before: string, after: string): { before: ChangedSpan; after: ChangedSpan } {
  const a = Array.from(before);
  const b = Array.from(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  while (start > 0 && inWord(a[start - 1]) && (inWord(a[start]) || inWord(b[start]))) start--;
  while (end > 0 && inWord(a[a.length - end]) && (inWord(a[a.length - 1 - end]) || inWord(b[b.length - 1 - end])))
    end--;
  const span = (chars: string[]): ChangedSpan => ({
    head: chars.slice(0, start).join(""),
    changed: chars.slice(start, chars.length - end).join(""),
    tail: chars.slice(chars.length - end).join(""),
  });
  return { before: span(a), after: span(b) };
}
