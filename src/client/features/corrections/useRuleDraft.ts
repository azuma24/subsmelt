import { useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "../../i18n";
import { useToast } from "../../ui/Toast";
import { useCommitOnLeave } from "../settings/committed-input";
import type { CorrectionRule } from "../../../shared/corrections";

type RuleText = Pick<CorrectionRule, "find" | "replace">;
/** A rule's text as typed, and as it was when the typing began. */
type RuleDraft = { base: RuleText; text: RuleText };

const edited = (draft: RuleDraft | null): draft is RuleDraft =>
  draft !== null && (draft.text.find !== draft.base.find || draft.text.replace !== draft.base.replace);
// An empty replacement deletes the word, so emptying one takes Enter, as in the add row.
const needsEnter = (draft: RuleDraft) => draft.text.replace === "" && draft.base.replace !== "";

/**
 * A rule's Find and Replace, saved together once focus leaves the rule's row,
 * or the row goes: a rule half rewritten is another, wrong rule.
 */
export function useRuleDraft(rule: CorrectionRule, onChange: (patch: Partial<RuleText>) => void) {
  const { t } = useTranslation();
  const { addToast } = useToast();
  const [draft, setDraftState] = useState<RuleDraft | null>(null);
  const draftRef = useRef(draft);
  const setDraft = (next: RuleDraft | null) => {
    draftRef.current = next;
    setDraftState(next);
  };

  const commit = (entered: boolean) => {
    const current = draftRef.current;
    if (!edited(current) || (!entered && needsEnter(current))) return false;
    const { base, text } = current;
    setDraft({ base: text, text });
    onChange({
      ...(text.find !== base.find ? { find: text.find } : {}),
      ...(text.replace !== base.replace ? { replace: text.replace } : {}),
    });
    return true;
  };

  useCommitOnLeave(edited(draft), () => {
    if (commit(false)) return;
    const current = draftRef.current;
    if (edited(current))
      addToast(t("settings.corrections.noReplacementNotSaved", { find: current.text.find }), "error");
  });

  return {
    text: draft?.text ?? rule,
    /** The row holds typing its rule does not have yet. */
    typed: edited(draft),
    waitsForEnter: edited(draft) && needsEnter(draft),
    type: (patch: Partial<RuleText>) => {
      const { base, text } = draftRef.current ?? { base: rule, text: rule };
      setDraft({
        base: { find: base.find, replace: base.replace },
        text: { find: text.find, replace: text.replace, ...patch },
      });
    },
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Enter" && !event.nativeEvent.isComposing) commit(true);
      if (event.key === "Escape") {
        // The drawer around the row closes on Escape, so one that undoes typing stops here.
        if (edited(draftRef.current)) event.preventDefault();
        setDraft(null);
      }
    },
    /** Focus left the row. A draft that waits for Enter stays on screen. */
    leave: () => {
      if (commit(false) || !edited(draftRef.current)) setDraft(null);
    },
    discard: () => setDraft(null),
  };
}
