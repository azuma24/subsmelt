import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Field, type FieldProps } from "../../ui/primitives";

/** While `ask` holds, closing or reloading the page asks first. Nothing is sent on the way out. */
export function useAskBeforeLeaving(ask: boolean) {
  useEffect(() => {
    if (!ask) return;
    const askFirst = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", askFirst);
    return () => window.removeEventListener("beforeunload", askFirst);
  }, [ask]);
}

/**
 * Commits a draft when its editor unmounts without a blur (Back, a route
 * change). `commit` decides itself whether the draft is fit to commit. A page
 * that closes or reloads unmounts nothing, so while a draft is uncommitted the
 * browser asks first instead.
 */
export function useCommitOnLeave(uncommitted: boolean, commit: () => void) {
  const latest = useRef(commit);
  latest.current = commit;
  // A layout cleanup runs before the page's own cleanup, which then sends this commit with the rest.
  useLayoutEffect(() => () => latest.current(), []);
  useAskBeforeLeaving(uncommitted);
}

/**
 * A structured value (a URL, a folder, a number, a secret) saves when it is
 * committed with Enter or by leaving the field, never at a typing pause: a
 * half-typed one is another, wrong value. Leaving is a blur or the field
 * unmounting (Back, a route change); closing the page asks first.
 * Escape puts the saved value back, or what `onEscape` returns. While the field
 * has focus, what it shows is the user's, so a refetch underneath does not replace it.
 */
export function useCommittedInput(value: string, commit: (value: string) => void, onEscape?: () => string | undefined) {
  // Null while the field does not have focus: it then shows `value`.
  const [draft, setDraft] = useState<string | null>(null);
  // The value the field had when focus arrived, or at its last commit.
  const [base, setBase] = useState(value);
  const uncommitted = draft !== null && draft !== base;

  // Unmounting happens outside React's events, so it reads the draft here.
  const pending = useRef<{ draft: string; commit: (value: string) => void } | null>(null);
  pending.current = uncommitted ? { draft, commit } : null;

  const commitPending = () => {
    const current = pending.current;
    pending.current = null;
    if (!current) return;
    setBase(current.draft);
    current.commit(current.draft);
  };
  useCommitOnLeave(uncommitted, commitPending);

  const restore = (to: string) => {
    pending.current = null;
    setBase(to);
    setDraft(to);
  };

  return {
    value: draft ?? value,
    onChange: setDraft,
    onFocus: () => {
      setBase(value);
      setDraft(value);
    },
    onBlur: () => {
      commitPending();
      setDraft(null);
    },
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key === "Enter" && !event.nativeEvent.isComposing) commitPending();
      if (event.key === "Escape") {
        const saved = onEscape?.();
        // A drawer around the field closes on Escape, so one that undoes typing stops here.
        if (pending.current || saved !== undefined) event.preventDefault();
        restore(saved ?? value);
      }
    },
  };
}

/** A Field that saves on Enter or when it is left. */
export function CommittedField({
  value,
  onCommit,
  onEscape,
  ...field
}: Omit<FieldProps, "onChange" | "onFocus" | "onBlur" | "onKeyDown"> & {
  onCommit: (value: string) => void;
  onEscape?: () => string | undefined;
}) {
  const input = useCommittedInput(value, onCommit, onEscape);
  return <Field {...field} {...input} />;
}
