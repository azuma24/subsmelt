import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "../../../i18n";
import * as api from "../../../api";
import type { Task } from "../../../types";
import { ActionButton } from "../../../ui/primitives";
import { str } from "../../../lib/settings-value";
import { useSettingsQuery } from "../../../hooks";
import { useToast } from "../../../ui/Toast";
import { useConfirm } from "../../../ui/ConfirmModal";
import { flattenFolderTree } from "../media-sources/model";
import { issueText } from "../../corrections/issues";
import { CorrectionFiles } from "../../corrections/CorrectionFiles";
import { ListEditor } from "../../corrections/ListEditor";
import { newList } from "../../corrections/model";
import {
  correctionRuleSetsIssues,
  parseCorrectionRuleSets,
  type CorrectionIssue,
  type CorrectionRuleSet,
} from "../../../../shared/corrections";
import { useCorrectionDraft, type CorrectionDraft } from "../../corrections/useCorrectionDraft";
import { useAskBeforeLeaving } from "../committed-input";

interface CorrectionsSectionProps {
  settings: Record<string, unknown>;
  updateAndSave: (key: string, value: unknown) => void;
  /** Saves the page's lists over lists changed elsewhere that they could not merge with. */
  keepMine: () => void;
  /** The page holds an edit of the lists back: it could not merge with lists changed elsewhere. */
  held: boolean;
}

/**
 * Settings → Corrections: every correction list, its folders and rules. The
 * Library's file panel switches lists on for a folder; this is the overview
 * and the place to edit lists in bulk. Like the rest of Settings it saves on
 * its own: each pick, and each typed name, find or replacement once its field
 * is left, as soon as the lists are valid.
 */
export function CorrectionsSection({ settings, updateAndSave, keepMine, held }: CorrectionsSectionProps) {
  const { t } = useTranslation();
  // The saved value is the server's, not the page form's: the form holds edits the
  // moment they are made, so reading it would mark a failed save as saved.
  const serverSettings = useSettingsQuery().data as Record<string, unknown> | undefined;
  const saved = api.listSnapshot(serverSettings ?? settings, "correction_rule_sets");
  const savedLists = saved.value;
  // The page form sends the revision of the lists each edit was made from.
  const draft = useCorrectionDraft(saved, (json) => updateAndSave("correction_rule_sets", json));
  const [folders, setFolders] = useState<string[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const { addToast } = useToast();
  const { confirm } = useConfirm();

  // Why the lists the server would refuse were not sent. A field left as the
  // section unmounts commits after its last render, so leaving reads this.
  const refusedRef = useRef<CorrectionIssue | null>(null);

  // Saved at once, not after a render: a field left as the section unmounts commits here too.
  // Lists changed back to the saved ones take back an edit still waiting in the page.
  const changeLists = (update: (lists: CorrectionRuleSet[]) => CorrectionRuleSet[]) => {
    const json = JSON.stringify(draft.setLists(update));
    refusedRef.current = correctionRuleSetsIssues(json)[0] ?? null;
    if (refusedRef.current) return;
    if (json !== JSON.stringify(parseCorrectionRuleSets(savedLists))) updateAndSave("correction_rule_sets", json);
    else if (str(settings.correction_rule_sets, "[]") !== savedLists) updateAndSave("correction_rule_sets", savedLists);
  };

  // The page's own Discard drops the held edit; the lists here follow it.
  const wasHeld = useRef(held);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reacts to the hold ending, reading the latest draft
  useEffect(() => {
    if (wasHeld.current && !held && str(settings.correction_rule_sets, "[]") === savedLists) draft.discard();
    wasHeld.current = held;
  }, [held]);

  // Saving follows at once, so a list with rules asks first.
  const deleteList = async (list: CorrectionRuleSet) => {
    const ok =
      list.rules.length === 0 ||
      (await confirm({
        title: t("settings.corrections.deleteListTitle", { name: list.name || t("settings.corrections.untitled") }),
        message: t("settings.corrections.deleteListMessage", { count: list.rules.length }),
        confirmLabel: t("settings.corrections.deleteList"),
        danger: true,
      }));
    if (ok) changeLists((lists) => lists.filter((l) => l.id !== list.id));
  };

  // A draft the server would refuse is never sent: leaving says why it was dropped,
  // and closing the page asks first.
  const onLeave = useRef(() => {});
  onLeave.current = () => {
    if (refusedRef.current) addToast(t("settings.saveFailed", { message: issueText(refusedRef.current, t) }), "error");
  };
  useEffect(() => () => onLeave.current(), []);
  useAskBeforeLeaving(draft.dirty && draft.errors.length > 0);

  useEffect(() => {
    let active = true;
    api
      .getFolderTree()
      .then((data) => active && setFolders(flattenFolderTree(data.root.children)))
      .catch(() => active && setFolders([]));
    api
      .getTasks()
      .then((data) => active && setTasks(data))
      .catch(() => active && setTasks([]));
    return () => {
      active = false;
    };
  }, []);
  const langCodes = useMemo(() => Array.from(new Set(tasks.map((task) => task.lang_code))).sort(), [tasks]);

  return (
    <div data-testid="primary-content" className="space-y-4">
      <p className="text-xs leading-6 text-faint">{t("settings.corrections.hint")}</p>
      <CorrectionFiles
        lists={draft.lists}
        disabled={draft.dirty || held || draft.errors.length > 0}
        onImport={(additions) => changeLists((lists) => [...lists, ...additions])}
      />
      {draft.lists.length === 0 && <p className="text-xs text-faint">{t("settings.corrections.noLists")}</p>}
      {draft.lists.map((list) => (
        <ListEditor
          key={list.id}
          list={list}
          folders={folders}
          langCodes={langCodes}
          saved={!draft.dirty}
          onChange={(update) => changeLists((lists) => lists.map((l) => (l.id === list.id ? update(l) : l)))}
          onDelete={() => void deleteList(list)}
        />
      ))}
      <ActionButton
        variant="ghost"
        size="sm"
        onClick={() => changeLists((lists) => [...lists, newList(t("settings.corrections.newListName"))])}
      >
        {t("settings.corrections.addList")}
      </ActionButton>
      <DraftProblems
        draft={draft}
        onDiscard={() => changeLists(() => parseCorrectionRuleSets(savedLists))}
        onKeep={() => {
          changeLists((lists) => lists);
          keepMine();
        }}
      />
    </div>
  );
}

/** Why the lists wait to save, with a way back to the saved lists. */
function DraftProblems({
  draft,
  onDiscard,
  onKeep,
}: {
  draft: CorrectionDraft;
  onDiscard: () => void;
  onKeep: () => void;
}) {
  const { t } = useTranslation();
  if (draft.changedElsewhere && draft.errors.length === 0)
    return <ChangedElsewhere onDiscard={onDiscard} onKeep={onKeep} />;
  if (!draft.dirty || draft.errors.length === 0) return null;
  return (
    <div className="sticky bottom-0 z-10 -mx-1 space-y-2 rounded-md border border-danger-line bg-surface p-3 shadow-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex-1 text-xs font-medium text-danger">
          {t("settings.corrections.fixBeforeSaving", { count: draft.errors.length })}
        </span>
        <ActionButton variant="ghost" size="sm" onClick={onDiscard}>
          {t("settings.corrections.discard")}
        </ActionButton>
      </div>
      <ul className="list-disc space-y-1 pl-5 text-xs text-danger">
        {draft.errors.map((issue) => {
          const text = issueText(issue, t);
          return <li key={text}>{text}</li>;
        })}
      </ul>
    </div>
  );
}

/** The lists changed elsewhere in a way the edits here could not merge with: keep them over it, or drop them. */
function ChangedElsewhere({ onDiscard, onKeep }: { onDiscard: () => void; onKeep: () => void }) {
  const { t } = useTranslation();
  return (
    <div
      role="alert"
      className="sticky bottom-0 z-10 -mx-1 flex flex-wrap items-center gap-2 rounded-md border border-warning-line bg-surface p-3 shadow-2"
    >
      <span className="flex-1 text-xs font-medium text-text">{t("settings.autosave.changedElsewhere")}</span>
      <ActionButton variant="quiet" size="sm" onClick={onDiscard}>
        {t("settings.autosave.discardMine")}
      </ActionButton>
      <ActionButton variant="ghost" size="sm" onClick={onKeep}>
        {t("settings.autosave.keepMine")}
      </ActionButton>
    </div>
  );
}
