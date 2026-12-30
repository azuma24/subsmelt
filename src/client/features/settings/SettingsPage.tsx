import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "../../i18n";
import * as api from "../../api";
import { getErrorMessage } from "../../lib";
import {
  LLM_STATUS_QUERY_KEY,
  useJobsQuery,
  useLibraryQuery,
  useLoadState,
  useSettingsQuery,
  useTasksQuery,
  useTranscriptionHealthQuery,
  useIsMobile,
  type LoadState,
} from "../../hooks";
import { SetupProgress, type SetupStep } from "./SetupProgress";
import { setupState } from "../library/setup-state";
import { useToast } from "../../ui/Toast";
import { Accordion, SettingsSection, PageHeader } from "../../ui/primitives";
import { LoadRegion } from "../../ui/QueryState";
import { str } from "../../lib/settings-value";
import {
  baseRevisions,
  changedElsewhere,
  changes,
  discardMine,
  EMPTY_FORM,
  edit,
  editMany,
  isDirty,
  keepMine,
  receiveServer,
  saved,
  saveStatus,
  sendFailed,
  sending,
  TYPING_PAUSE_MS,
  view,
  type Refusals,
  type SettingsForm,
  type SettingsValues,
} from "./settings-form";
import { EngineSection } from "./sections/EngineSection";
import { CorrectionsSection } from "./sections/CorrectionsSection";
import { InterfaceSection } from "./sections/InterfaceSection";
import { ConnectionsPanel } from "./ConnectionsPanel";
import { SourcesSection } from "./sections/SourcesSection";
import { SttSection } from "./sections/SttSection";
import { YoutubeSection } from "./sections/YoutubeSection";
import { SettingsSubpageLinks } from "./SettingsSubpageLinks";
import { useAskBeforeLeaving } from "./committed-input";
import { failureReasons, SaveFailureReason, SaveStatusLine } from "./SaveStatusLine";
import { ConfigLoadErrorBanner, configLoadFailureOf } from "./ConfigLoadErrorBanner";
import {
  SETTINGS_SECTIONS,
  SETTINGS_SECTION_KEYS,
  settingsSection,
  type SettingsSectionKey,
} from "./settings-navigation";

/** saved: written as sent. refused: written, minus keys the server refused. failed: nothing written. */
type SaveOutcome = "saved" | "refused" | "failed";

const speechConnectionFields = ["transcription_provider", "transcription_backend_url", "transcription_backend_token"];

const without = (body: SettingsValues, keys: string[]): SettingsValues =>
  Object.fromEntries(Object.entries(body).filter(([key]) => !keys.includes(key)));
const only = (body: SettingsValues, keys: string[]): SettingsValues =>
  Object.fromEntries(Object.entries(body).filter(([key]) => keys.includes(key)));

export function SettingsPage() {
  const isMobile = useIsMobile();
  const { t } = useTranslation();
  const { addToast } = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const settingsQuery = useSettingsQuery();
  const settingsLoad = useLoadState(settingsQuery);
  const tasksQuery = useTasksQuery();
  const tasksLoad = useLoadState(tasksQuery);
  const jobsQuery = useJobsQuery();
  const jobsLoad = useLoadState(jobsQuery);
  // A cached snapshot seeds the form at once; otherwise the effect below delivers it.
  const [form, setForm] = useState<SettingsForm>(() =>
    settingsQuery.data ? receiveServer(EMPTY_FORM, settingsQuery.data) : EMPTY_FORM,
  );
  const settings = useMemo(() => view(form), [form]);
  const dirty = isDirty(form);
  const configLoadFailure = configLoadFailureOf(settings);
  const transcriptionHealthQuery = useTranscriptionHealthQuery(Boolean(str(settings.transcription_backend_url)));
  const [saveScheduled, setSaveScheduled] = useState(false);
  const status = saveStatus(form, saveScheduled);
  const [testingTranscription, setTestingTranscription] = useState(false);
  const [transcriptionTestResult, setTranscriptionTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  // ?section=youtube lets other pages link straight to a section.
  const [params] = useSearchParams();
  const activeSection = settingsSection(params.get("section"));

  // Synchronous mirror of `form` so rapid updateAndSave() calls in the same
  // tick build on each other instead of overwriting from a stale render closure.
  const formRef = useRef<SettingsForm>(form);
  // Serializes save POSTs so the last-issued (most complete) body is also the last write.
  const saveChainRef = useRef<Promise<SaveOutcome>>(Promise.resolve("saved"));
  // Typing coalesces into one POST per pause instead of one per keystroke.
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The latest save, so a save asked for again joins it instead of posting twice:
  // always while it waits its turn (it will carry every edit made by then), and
  // once sent only when it carries the same edits (a field left as the page unmounts).
  // `body` stays null until it is sent.
  const queuedSaveRef = useRef<{ body: string | null; outcome: Promise<SaveOutcome> } | null>(null);

  const applyForm = (next: SettingsForm) => {
    formRef.current = next;
    setForm(next);
  };

  // A refetch (scan:complete invalidation, window focus) only replaces the
  // server snapshot; keys the user is still editing keep their local value.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the server snapshot changes; applyForm only writes refs and state
  useEffect(() => {
    if (settingsQuery.data) applyForm(receiveServer(formRef.current, settingsQuery.data));
  }, [settingsQuery.data]);

  const clearSaveTimer = () => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    setSaveScheduled(false);
  };

  // A key the server refuses does not hold the others back: they are sent again
  // without it, and it waits, with its reason, to go along with the next save.
  // A list changed elsewhere since it was edited is merged and sent once more;
  // one that cannot merge, or changes again meanwhile, waits to be kept or discarded.
  const send = (body: SettingsValues, merged = false): Promise<SaveOutcome> => {
    applyForm(sending(formRef.current));
    return api
      .saveSettings(body, baseRevisions(formRef.current, body))
      .then((result): SaveOutcome => {
        // The server skips keys it does not use, such as a setting an older page still sends.
        const unused: Refusals = Object.fromEntries(
          (result?.rejected ?? []).map((key) => [key, t("settings.rejectedKeys", { keys: key })]),
        );
        applyForm(saved(formRef.current, body, unused, result?.revisions));
        if (speechConnectionFields.some((key) => key in body && !(key in unused))) {
          setTranscriptionTestResult(null);
          void queryClient.resetQueries({ queryKey: ["transcription-health"] });
        }
        void queryClient.invalidateQueries({ queryKey: ["settings"] });
        void queryClient.invalidateQueries({ queryKey: LLM_STATUS_QUERY_KEY });
        return Object.keys(unused).length > 0 ? "refused" : "saved";
      })
      .catch((e: unknown): SaveOutcome | Promise<SaveOutcome> => {
        const current = api.changedElsewhereOf(e);
        if (current) {
          applyForm(changedElsewhere(formRef.current, current, { final: merged }));
          void queryClient.invalidateQueries({ queryKey: ["settings"] });
          const held = (outcome: SaveOutcome): SaveOutcome =>
            outcome === "saved" && formRef.current.changedElsewhere.length > 0 ? "refused" : outcome;
          const again = only(changes(formRef.current), Object.keys(body));
          if (Object.keys(again).length === 0) return held("saved");
          return send(again, true).then(held);
        }
        const refused = e instanceof api.ApiError ? e.invalid : undefined;
        if (!refused) {
          applyForm(sendFailed(formRef.current, getErrorMessage(e)));
          return "failed";
        }
        applyForm(saved(formRef.current, {}, refused));
        const rest = without(body, Object.keys(refused));
        if (Object.keys(rest).length === 0) return "refused";
        return send(rest).then((outcome) => (outcome === "saved" ? "refused" : outcome));
      });
  };

  // Every save goes through here, and carries every pending edit. Its body is read
  // when its turn comes, not when it is asked for: the save before it may have held
  // a list back, or merged it onto a newer revision, and an older body would undo that.
  const persist = (): Promise<SaveOutcome> => {
    clearSaveTimer();
    const pending = changes(formRef.current);
    if (Object.keys(pending).length === 0) return Promise.resolve("saved");
    const latest = queuedSaveRef.current;
    if (latest && (latest.body === null || latest.body === JSON.stringify(pending))) return latest.outcome;
    const outcome = saveChainRef.current.then(() => {
      const body = changes(formRef.current);
      queued.body = JSON.stringify(body);
      return Object.keys(body).length === 0 ? "saved" : send(body);
    });
    const queued: { body: string | null; outcome: Promise<SaveOutcome> } = { body: null, outcome };
    saveChainRef.current = queued.outcome;
    queuedSaveRef.current = queued;
    void queued.outcome.then(() => {
      if (queuedSaveRef.current === queued) queuedSaveRef.current = null;
    });
    return queued.outcome;
  };

  const updateAndSave = async (key: string, value: unknown): Promise<SaveOutcome> => {
    applyForm(edit(formRef.current, key, value));
    return persist();
  };

  // The drawer's switch saves immediately. Leave no failed toggle behind for
  // an unrelated settings edit to apply after the drawer has been closed.
  const saveScan = async (value: string) => {
    const key = "scan_exclude_folders";
    const previous = formRef.current.edits[key];
    await updateAndSave(key, value);
    const current = formRef.current;
    if (!(key in current.edits)) return null;
    if (current.changedElsewhere.includes(key)) return t("settings.autosave.changedElsewhere");
    if (current.edits[key] === value) applyForm(edit(current, key, previous ?? current.server?.[key]));
    return (
      current.refused[key] ??
      (current.settled.kind === "failed" ? current.settled.message : t("settings.autosave.failed"))
    );
  };

  const updateManyAndSave = async (updates: Record<string, unknown>) => {
    applyForm(editMany(formRef.current, updates));
    await persist();
  };

  // For typing: saved once the typing pauses.
  const updateAndSaveDebounced = (key: string, value: unknown) => {
    applyForm(edit(formRef.current, key, value));
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => void persist(), TYPING_PAUSE_MS);
    setSaveScheduled(true);
  };

  const keepMineAndSave = () => {
    applyForm(keepMine(formRef.current));
    void persist();
  };

  // Leaving Settings for another page of the app saves what is still unsaved,
  // typing that waits for its pause included. A reload or a closed tab unmounts
  // nothing and sends nothing, so while anything is unsaved the browser asks first.
  useAskBeforeLeaving(dirty);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once on unmount, reading the latest form through refs
  useEffect(
    () => () => {
      if (!isDirty(formRef.current)) return;
      void persist().then((outcome) => {
        if (outcome === "saved" && formRef.current.changedElsewhere.length === 0) return;
        const reasons = failureReasons(saveStatus(formRef.current, false), t);
        addToast(t("settings.saveFailed", { message: reasons.join(" ") }), "error");
      });
    },
    [],
  );

  const handleTranscriptionTest = async (urlWaitsForToken: boolean) => {
    setTestingTranscription(true);
    setTranscriptionTestResult(null);
    try {
      // The test runs against the saved settings, so pending edits are saved first,
      // and a URL the server did not take would test the old host instead.
      if (dirty && (await persist()) === "failed") return;
      if (urlWaitsForToken || speechConnectionFields.some((key) => key in formRef.current.edits)) {
        setTranscriptionTestResult({ ok: false, message: t("settings.transcription.saveUrlFirst") });
        return;
      }
      const { data: result, error } = await transcriptionHealthQuery.refetch();
      if (error) throw error;
      // A changed connection clears the query and cancels the previous test.
      if (!result) return;
      const rejected = result.health?.tokenAccepted === false;
      const ok = result.ok && !rejected;
      const message = rejected
        ? t("settings.transcription.readiness.tokenRejectedSummary")
        : ok
          ? t("settings.transcription.testReachable")
          : result.message || result.reason || t("settings.transcription.testNotReachable");
      setTranscriptionTestResult({ ok, message });
      addToast(message, ok ? "success" : "error");
    } catch (e: unknown) {
      const message = getErrorMessage(e);
      setTranscriptionTestResult({ ok: false, message });
      addToast(message, "error");
    } finally {
      setTestingTranscription(false);
    }
  };

  // NOTE: The section trees below are intentionally NOT wrapped in useMemo.
  // Each one closes over the inline updateAndSave()/updateAndSaveDebounced()
  // handlers, which are recreated every render and depend on the save refs and
  // the latest `settings`/`dirty`. Memoizing them correctly would mean listing
  // all of those (defeating the memo) or hoisting the handlers into useCallback.
  //
  // Every control saves on its own: a pick (toggle, select, button) and a
  // committed structured value (Enter, or leaving the field) through
  // updateAndSave at once; free text through updateAndSaveDebounced once it pauses.
  const sectionMeta: Record<SettingsSectionKey, { description: string; content: ReactNode }> = {
    llm: {
      description: t("settings.llmConnection.description"),
      content: (
        <ConnectionsPanel
          settings={settings}
          updateAndSave={updateAndSave}
          updateAndSaveDebounced={updateAndSaveDebounced}
          addToast={addToast}
        />
      ),
    },
    engine: {
      description: t("settings.translationEngine.description"),
      content: (
        <EngineSection
          settings={settings}
          updateAndSave={updateAndSave}
          updateAndSaveDebounced={updateAndSaveDebounced}
        />
      ),
    },
    corrections: {
      description: t("settings.corrections.description"),
      content: (
        <CorrectionsSection
          settings={settings}
          updateAndSave={updateAndSave}
          keepMine={keepMineAndSave}
          held={form.changedElsewhere.includes("correction_rule_sets")}
        />
      ),
    },
    sources: {
      description: t("settings.sources.intro"),
      content: <SourcesSection settings={settings} updateAndSave={updateAndSave} saveScan={saveScan} />,
    },
    stt: {
      description: t("settings.transcription.description"),
      content: (
        <SttSection
          settings={settings}
          updateAndSave={updateAndSave}
          updateManyAndSave={updateManyAndSave}
          healthQuery={transcriptionHealthQuery}
          dirty={dirty}
          onTest={handleTranscriptionTest}
          testing={testingTranscription}
          testResult={transcriptionTestResult}
        />
      ),
    },
    youtube: {
      description: t("settings.youtube.description"),
      content: <YoutubeSection settings={settings} updateAndSave={updateAndSave} />,
    },
    iface: {
      description: t("settings.interface.description"),
      content: <InterfaceSection />,
    },
  };

  // The sections wait for the form, not the query: the form takes each snapshot one
  // commit after the query has it, and a control mounted in that commit edits a blank form.
  const formLoad: LoadState = settingsLoad.kind === "ready" && !form.server ? { kind: "loading" } : settingsLoad;
  const sectionBody = (key: SettingsSectionKey) => (
    <LoadRegion
      state={formLoad}
      label={t(SETTINGS_SECTIONS[key])}
      skeleton={<SettingsFieldsSkeleton />}
      loadFailed={(message) => t("settings.loadFailed", { message })}
      refreshFailed={(message) => t("settings.refreshFailed", { message })}
      onRetry={() => settingsQuery.refetch()}
      className="space-y-4"
    >
      {sectionMeta[key].content}
    </LoadRegion>
  );

  // Share the Library's preview without starting a media walk from Settings.
  const preview = useLibraryQuery(false);
  const setup = setupState(settingsQuery.data, tasksQuery.data, jobsQuery.data?.jobs, preview.data?.files);
  const checklistLoad: LoadState =
    [tasksLoad, jobsLoad].find((load) => load.kind === "failed") ??
    (tasksQuery.data && jobsQuery.data ? { kind: "ready", error: null, placeholder: false } : { kind: "loading" });
  const checklistFailed = (message: string) => t("settings.setup.loadFailed", { message });
  const setupSteps: SetupStep[] = [
    {
      key: "llm",
      done: setup.connection,
      title: t("dashboard.quickStart.llmTitle"),
      hint: t("dashboard.quickStart.llmHint"),
      actionLabel: t("settings.setup.goToSection"),
      // Already in Settings — jump to the section rather than navigating away.
      onAction: () => navigate("/settings"),
    },
    {
      key: "tasks",
      done: setup.targets,
      title: t("dashboard.quickStart.tasksTitle"),
      hint: t("dashboard.quickStart.tasksHint"),
      actionLabel: t("dashboard.quickStart.openTranslations"),
      onAction: () => navigate("/settings/languages"),
    },
    {
      key: "media",
      done: setup.media,
      title: t("dashboard.quickStart.mediaTitle"),
      hint: t("dashboard.quickStart.mediaHint"),
      actionLabel: t("nav.library"),
      // Scanning lives in the Library; don't duplicate the action here.
      onAction: () => navigate("/"),
    },
  ];

  return (
    <div className="flex min-h-full flex-col">
      <PageHeader
        title={t("settings.title")}
        actions={
          <SaveStatusLine
            status={status}
            onRetry={() => void persist()}
            onKeepMine={keepMineAndSave}
            onDiscardMine={() => applyForm(discardMine(formRef.current))}
          />
        }
      >
        <SaveFailureReason status={status} />
      </PageHeader>

      <div className="w-full max-w-5xl flex-1 p-4">
        {configLoadFailure && (
          <div className="mb-4">
            <ConfigLoadErrorBanner failure={configLoadFailure} />
          </div>
        )}
        {settingsQuery.data && (
          <LoadRegion
            state={checklistLoad}
            label={t("dashboard.quickStart.title")}
            skeleton={null}
            loadFailed={checklistFailed}
            refreshFailed={checklistFailed}
            onRetry={() =>
              Promise.all(
                [tasksQuery, jobsQuery].filter((query) => query.data === undefined).map((query) => query.refetch()),
              )
            }
            errorClassName="mb-4"
          >
            <SetupProgress steps={setupSteps} />
          </LoadRegion>
        )}
        {isMobile ? (
          <div key={activeSection} className="space-y-3">
            {/* The pages of their own come first: below, an open section can run several screens long.
                The linked section opens next, so its first fields show on the first screen. */}
            <SettingsSubpageLinks variant="rows" />
            {[activeSection, ...SETTINGS_SECTION_KEYS.filter((key) => key !== activeSection)].map((key) => (
              <Accordion key={key} title={t(SETTINGS_SECTIONS[key])} defaultOpen={key === activeSection}>
                <div className="space-y-4">
                  <p className="text-xs leading-6 text-muted">{sectionMeta[key].description}</p>
                  {sectionBody(key)}
                </div>
              </Accordion>
            ))}
          </div>
        ) : (
          <SettingsSection
            title={t(SETTINGS_SECTIONS[activeSection])}
            description={sectionMeta[activeSection].description}
          >
            {sectionBody(activeSection)}
          </SettingsSection>
        )}

        <p className="pt-4 text-center text-xs text-faint">
          {t("settings.about.version", { version: __APP_VERSION__ })}
        </p>
      </div>
    </div>
  );
}

function SettingsFieldsSkeleton() {
  const block = "animate-pulse rounded-sm bg-surface-highlight motion-reduce:animate-none";
  return (
    <div className="space-y-4" aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <div key={i} className="space-y-2">
          <div className={`h-3 w-32 ${block}`} />
          <div className={`h-10 ${block}`} />
        </div>
      ))}
    </div>
  );
}
