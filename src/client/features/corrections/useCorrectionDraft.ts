import { useEffect, useMemo, useRef, useState } from "react";
import type { ListSnapshot } from "../../api";
import { rebaseList } from "../../lib/list-merge";
import {
  correctionRuleSetsIssues,
  parseCorrectionRuleSets,
  type CorrectionIssue,
  type CorrectionRuleSet,
} from "../../../shared/corrections";

export interface CorrectionDraft {
  lists: CorrectionRuleSet[];
  /** Returns the lists it set, so a caller can save them before React renders them. */
  setLists: (update: (lists: CorrectionRuleSet[]) => CorrectionRuleSet[]) => CorrectionRuleSet[];
  dirty: boolean;
  /** Why the draft cannot be saved; empty when it can. */
  errors: CorrectionIssue[];
  saving: boolean;
  /**
   * The lists were changed elsewhere in a way this draft's edits could not merge
   * with (an edited rule deleted there, or the same field changed both ways).
   * The draft still shows the edits; saving puts them over the lists as they are now.
   */
  changedElsewhere: boolean;
  save: () => Promise<void>;
  discard: () => void;
}

/**
 * A local, validated draft of the `correction_rule_sets` setting. Edits stay
 * here until saved: the server refuses a whole settings request over one
 * invalid rule, so a half-typed rule must never be sent. While nothing is
 * being edited the draft follows the saved value (it arrives after the first
 * render, and changes when the other editor saves). While something is,
 * the edits are merged into the saved value as it changes, so a draft made on
 * old lists never brings back what was deleted elsewhere or undoes what was
 * changed there. `persist` gets the lists the draft was made from with the
 * draft, for the revision a save of a whole list needs.
 */
export function useCorrectionDraft(
  saved: ListSnapshot,
  persist: (json: string, base: ListSnapshot) => unknown,
): CorrectionDraft {
  const [lists, setListsState] = useState<CorrectionRuleSet[]>(() => parseCorrectionRuleSets(saved.value));
  const [baseline, setBaseline] = useState(saved);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const listsRef = useRef(lists);
  listsRef.current = lists;

  const serialized = JSON.stringify(lists);
  const dirty = serialized !== JSON.stringify(parseCorrectionRuleSets(baseline.value));

  useEffect(() => {
    if (saved.value === baseline.value && saved.revision === baseline.revision) return;
    if (dirty) {
      const rebased = rebaseList(baseline.value, JSON.stringify(listsRef.current), saved.value);
      const next = parseCorrectionRuleSets(rebased.value);
      listsRef.current = next;
      setListsState(next);
      if (!rebased.clean) setConflict(true);
    } else setListsState(parseCorrectionRuleSets(saved.value));
    setBaseline(saved);
  }, [saved, baseline, dirty]);

  useEffect(() => {
    if (!dirty) setConflict(false);
  }, [dirty]);

  const errors = useMemo(() => correctionRuleSetsIssues(serialized), [serialized]);
  const changedElsewhere = conflict && dirty;

  return {
    lists,
    setLists: (update) => {
      const next = update(listsRef.current);
      listsRef.current = next;
      setListsState(next);
      return next;
    },
    dirty,
    errors,
    saving,
    changedElsewhere,
    save: async () => {
      if (errors.length || !dirty) return;
      setSaving(true);
      try {
        // No baseline update here: the saved value comes back through `saved`
        // (at once from the Settings form, after a refetch elsewhere), and a
        // failed save must leave the draft looking unsaved.
        await persist(serialized, baseline);
        setConflict(false);
      } catch {
        // Reported by whoever saved (a toast); the draft stays unsaved so nothing is lost.
      } finally {
        setSaving(false);
      }
    },
    discard: () => {
      setConflict(false);
      setListsState(parseCorrectionRuleSets(baseline.value));
    },
  };
}
