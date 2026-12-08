import { useId, useRef, useState } from "react";
import { useTranslation } from "../../i18n";
import * as api from "../../api";
import type { LlmConnection, LlmMode, LlmProvider } from "../../types";
import {
  CUT_OFF_RETRY_OFF,
  DEFAULT_CUT_OFF_RETRY_EFFORT,
  DEFAULT_LOCAL_ENDPOINT,
  DEFAULT_TEMPERATURE,
  REASONING_EFFORTS,
  sameKeyServer,
  TEMPERATURE_RANGE,
} from "../../../shared/llm";
import { str } from "../../lib/settings-value";
import { Field, RowActionsMenu, Select } from "../../ui/primitives";
import { FORM_CONTROL_CLS, FORM_LABEL_CLS } from "../../ui/form-classes";
import { Icon } from "../../ui/Icon";
import { useConfirm } from "../../ui/ConfirmModal";
import { DEFAULT_PARALLEL_CHUNKS } from "./settings-model";
import type { EditKind } from "./settings-form";
import { ToggleRow } from "./sections/shared";
import { ParallelChunksField } from "./ConnectionBenchmark";
import { CommittedField, useCommittedInput } from "./committed-input";
import { SecretForNewServer, useHeldMoves } from "./NewServerSecret";
import { useIsMobile } from "../../hooks";

const PROVIDERS: LlmProvider[] = ["local", "openai", "anthropic", "gemini"];
const REDACTED_SECRET = "__SUBSMELT_SECRET_REDACTED__";

const MODE_HELP_KEY: Record<LlmMode, string> = {
  single: "settings.connections.modeHelpSingle",
  fallback: "settings.connections.modeHelpFallback",
  parallel: "settings.connections.modeHelpParallel",
};

/** An emptied field clears the override; a typed number is kept inside the range the server accepts. */
function temperatureFromInput(value: string): number | undefined {
  const parsed = value.trim() ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed)) return undefined;
  return Math.min(TEMPERATURE_RANGE.max, Math.max(TEMPERATURE_RANGE.min, parsed));
}

const selectCls = FORM_CONTROL_CLS;
const labelCls = FORM_LABEL_CLS;

type ToastFn = (message: string, type: "success" | "error" | "info") => void;

interface ConnectionsPanelProps {
  settings: Record<string, unknown>;
  updateAndSave: (key: string, value: unknown) => void;
  updateAndSaveDebounced: (key: string, value: unknown) => void;
  addToast: ToastFn;
}

function genId(): string {
  try {
    if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  } catch {
    /* fall through */
  }
  return `conn-${Math.random().toString(36).slice(2, 10)}`;
}

/** A card as Test and Find maximum send it: a saved key stays on the server, named by `connectionId`. */
function connectionRequest(c: LlmConnection): api.ConnectionRequest {
  return {
    provider: c.provider,
    connectionId: c.id,
    ...(c.apiKey !== REDACTED_SECRET ? { apiKey: c.apiKey } : {}),
    model: c.model,
    endpoint: c.endpoint,
    cutOffRetryEffort: c.cutOffRetryEffort,
    temperature: c.temperature,
  };
}

/** Another server picked for a connection whose saved key stays with the old one. */
type NewServer = Pick<LlmConnection, "provider" | "endpoint">;

function parseConnections(raw: unknown): LlmConnection[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) return arr as LlmConnection[];
  } catch {
    /* ignore */
  }
  return [];
}

export function ConnectionsPanel({ settings, updateAndSave, updateAndSaveDebounced, addToast }: ConnectionsPanelProps) {
  const { t } = useTranslation();
  const { confirm } = useConfirm();
  const modeLabelId = useId();
  const [modelsByConn, setModelsByConn] = useState<Record<string, string[]>>({});
  const [loadingByConn, setLoadingByConn] = useState<Record<string, boolean>>({});
  const [testingByConn, setTestingByConn] = useState<Record<string, boolean>>({});
  const [testResultByConn, setTestResultByConn] = useState<
    Record<string, { ok: boolean; message: string } | undefined>
  >({});
  const [showKeyByConn, setShowKeyByConn] = useState<Record<string, boolean>>({});
  // Per-card override of the default expansion. Absent = follow the default for
  // the current mode (see `defaultExpanded` below).
  const [expandedByConn, setExpandedByConn] = useState<Record<string, boolean>>({});
  const conns = parseConnections(settings.llm_connections);
  // A switch to another server waits here, and is saved together with the key for it in one request.
  const newServers = useHeldMoves<NewServer>((held) => {
    for (const c of conns.filter((x) => held[x.id]))
      addToast(t("settings.connections.newServerNotSaved", { label: c.label }), "error");
  });
  const shown = (c: LlmConnection): LlmConnection => ({ ...c, ...newServers.get(c.id) });
  // The key typed on a connection added on this page before its first address: that
  // first address takes it along, as there was no earlier key to protect.
  const keysOfAdded = useRef<Record<string, string>>({});
  const mode = ((settings.llm_mode as LlmMode) || "single") as LlmMode;
  const activeId = (settings.active_connection_id as string) || conns[0]?.id || "";
  const globalTemperature = String(DEFAULT_TEMPERATURE);
  const globalParallelChunks = str(settings.parallel_chunks, DEFAULT_PARALLEL_CHUNKS);

  const writeConns = (next: LlmConnection[], how: EditKind = "pick") =>
    (how === "typing" ? updateAndSaveDebounced : updateAndSave)("llm_connections", JSON.stringify(next));

  const updateConn = (id: string, patch: Partial<LlmConnection>, how: EditKind = "pick") => {
    if (patch.apiKey !== undefined && id in keysOfAdded.current) keysOfAdded.current[id] = patch.apiKey;
    writeConns(
      conns.map((c) => (c.id === id ? { ...c, ...patch } : c)),
      how,
    );
  };

  const addConn = () => {
    const id = genId();
    const next: LlmConnection = {
      id,
      label: t("settings.connections.defaultLabel", { index: conns.length + 1 }),
      provider: "local",
      apiKey: "",
      model: "",
      endpoint: DEFAULT_LOCAL_ENDPOINT,
      enabled: true,
      order: conns.length,
    };
    keysOfAdded.current[id] = "";
    writeConns([...conns, next]);
    // A brand-new connection has nothing configured yet — always open it.
    setExpandedByConn((s) => ({ ...s, [id]: true }));
  };

  // Removing saves at once and deletes the saved key with it, so it asks first.
  const removeConn = async (id: string) => {
    const removed = conns.find((c) => c.id === id);
    const label = removed?.label || t("settings.connections.connectionName");
    const ok = await confirm({
      title: t("settings.connections.removeTitle", { label }),
      message: t(removed?.apiKey ? "settings.connections.removeMessageKey" : "settings.connections.removeMessage", {
        label,
      }),
      confirmLabel: t("settings.connections.remove"),
      danger: true,
    });
    if (!ok) return;
    const next = conns.filter((c) => c.id !== id).map((c, i) => ({ ...c, order: i }));
    writeConns(next);
    if (activeId === id) updateAndSave("active_connection_id", next[0]?.id || "");
  };

  const moveConn = (id: string, dir: -1 | 1) => {
    const idx = conns.findIndex((c) => c.id === id);
    const swap = idx + dir;
    if (idx < 0 || swap < 0 || swap >= conns.length) return;
    const next = [...conns];
    [next[idx], next[swap]] = [next[swap], next[idx]];
    writeConns(next.map((c, i) => ({ ...c, order: i })));
  };

  const retarget = (id: string, patch: Partial<NewServer>) => {
    const c = conns.find((x) => x.id === id);
    if (!c) return;
    const next = { ...shown(c), ...patch };
    const typedKey = keysOfAdded.current[id];
    // A key typed before the first address goes with it; after that the key belongs to that address.
    delete keysOfAdded.current[id];
    // Any key counts: one saved moments ago is still plain text here until the page refetches.
    if (typedKey === undefined && c.apiKey && !sameKeyServer(c, next)) {
      newServers.hold(id, { provider: next.provider, endpoint: next.endpoint });
      return;
    }
    newServers.release(id);
    updateConn(id, { provider: next.provider, endpoint: next.endpoint, ...(typedKey ? { apiKey: typedKey } : {}) });
  };

  const saveNewServer = (id: string, apiKey: string) => {
    const target = newServers.get(id);
    if (!target) return;
    newServers.release(id);
    updateConn(id, { ...target, apiKey });
  };

  const changeProvider = (id: string, provider: LlmProvider) => {
    const c = conns.find((x) => x.id === id);
    const patch: Partial<LlmConnection> = { provider };
    if (provider === "local" && !(c && shown(c).endpoint)) patch.endpoint = DEFAULT_LOCAL_ENDPOINT;
    retarget(id, patch);
    setModelsByConn((m) => ({ ...m, [id]: [] }));
  };

  // A saved connection's key comes back redacted, so the client cannot resend
  // it. `connectionId` lets the server use the stored key when the provider and
  // endpoint still match; a freshly typed key is still sent and wins.
  const fetchModels = async (c: LlmConnection) => {
    if (newServers.get(c.id)) {
      addToast(t("settings.connections.newServerKeyFirst"), "error");
      return;
    }
    setLoadingByConn((s) => ({ ...s, [c.id]: true }));
    try {
      // POST so the API key travels in the body, not the query string (avoids
      // leaking it via server logs, proxies, or Referer headers). fetchJSON
      // centralizes error handling (throws ApiError on non-2xx with the server
      // error message) for consistency with the rest of the API layer.
      const data = await api.fetchJSON<{ models?: string[]; error?: string }>("/models", {
        method: "POST",
        body: JSON.stringify({
          provider: c.provider,
          connectionId: c.id,
          ...(c.apiKey && c.apiKey !== REDACTED_SECRET ? { key: c.apiKey } : {}),
          ...(c.provider === "local" && c.endpoint ? { endpoint: c.endpoint } : {}),
        }),
      });
      if (data.models?.length) setModelsByConn((m) => ({ ...m, [c.id]: data.models as string[] }));
      else addToast(data.error || t("settings.llmConnection.noModelsFound"), "error");
    } catch (e: unknown) {
      addToast(e instanceof Error ? e.message : String(e), "error");
    }
    setLoadingByConn((s) => ({ ...s, [c.id]: false }));
  };

  const testConn = async (c: LlmConnection) => {
    if (newServers.get(c.id)) {
      setTestResultByConn((s) => ({
        ...s,
        [c.id]: { ok: false, message: t("settings.connections.newServerKeyFirst") },
      }));
      return;
    }
    setTestingByConn((s) => ({ ...s, [c.id]: true }));
    setTestResultByConn((s) => ({ ...s, [c.id]: undefined }));
    try {
      const result = await api.testConnection(connectionRequest(c));
      setTestResultByConn((s) => ({ ...s, [c.id]: result }));
      addToast(`${c.label}: ${result.message}`, result.ok ? "success" : "error");
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      setTestResultByConn((s) => ({ ...s, [c.id]: { ok: false, message } }));
      addToast(message, "error");
    }
    setTestingByConn((s) => ({ ...s, [c.id]: false }));
  };

  return (
    <div data-testid="primary-content" className="space-y-4">
      {/* Mode selector */}
      <div>
        <label id={modeLabelId} className={labelCls}>
          {t("settings.connections.mode")}
        </label>
        <div
          role="group"
          aria-labelledby={modeLabelId}
          className="flex overflow-hidden rounded-sm border border-border"
        >
          {(["single", "fallback", "parallel"] as LlmMode[]).map((m) => (
            <button
              type="button"
              key={m}
              onClick={() => updateAndSave("llm_mode", m)}
              aria-pressed={mode === m}
              className={`flex-1 border-r border-border py-2 text-xs font-medium transition-colors last:border-r-0 min-h-touch md:min-h-0 ${
                mode === m
                  ? "bg-accent-soft text-accent"
                  : "bg-surface-raised text-muted hover:bg-surface-highlight hover:text-text"
              }`}
            >
              {t(`settings.connections.mode${m.charAt(0).toUpperCase()}${m.slice(1)}`)}
            </button>
          ))}
        </div>
        <p className="mt-2 text-xs leading-relaxed text-faint">{t(MODE_HELP_KEY[mode])}</p>
        {mode === "parallel" && conns.filter((c) => c.enabled !== false).length >= 2 && (
          <div className="mt-3">
            <ToggleRow
              title={t("settings.connections.splitFile")}
              description={t("settings.connections.splitFileHelp")}
              checked={settings.llm_split_file === "1"}
              onChange={(checked) => updateAndSave("llm_split_file", checked ? "1" : "0")}
            />
          </div>
        )}
      </div>

      {/* Connection cards. In `single` mode only the active connection is
          expanded — the others collapse to a one-line summary, since their
          endpoint/key/model have no effect until they are made active. In
          fallback/parallel mode every connection is live, so all cards open. */}
      <div className="space-y-3">
        {conns.map((c, i) => {
          const isActive = activeId === c.id;
          const defaultExpanded = mode !== "single" || isActive;
          return (
            <ConnectionCard
              key={c.id}
              conn={shown(c)}
              savedEndpoint={c.endpoint}
              awaitingKey={Boolean(newServers.get(c.id))}
              onNewServer={(patch) => retarget(c.id, patch)}
              onKeyForNewServer={(apiKey) => saveNewServer(c.id, apiKey)}
              onCancelNewServer={() => newServers.release(c.id)}
              index={i}
              total={conns.length}
              mode={mode}
              isActive={isActive}
              expanded={expandedByConn[c.id] ?? defaultExpanded}
              onToggleExpanded={() => setExpandedByConn((s) => ({ ...s, [c.id]: !(s[c.id] ?? defaultExpanded) }))}
              models={modelsByConn[c.id] || []}
              loadingModels={Boolean(loadingByConn[c.id])}
              testing={Boolean(testingByConn[c.id])}
              testResult={testResultByConn[c.id]}
              showKey={Boolean(showKeyByConn[c.id])}
              onToggleShowKey={() => setShowKeyByConn((s) => ({ ...s, [c.id]: !s[c.id] }))}
              onSetActive={() => updateAndSave("active_connection_id", c.id)}
              onPatch={(patch, how) => updateConn(c.id, patch, how)}
              onChangeProvider={(p) => changeProvider(c.id, p)}
              onMove={(dir) => moveConn(c.id, dir)}
              onRemove={() => void removeConn(c.id)}
              onFetchModels={() => fetchModels(c)}
              onTest={() => testConn(c)}
              globalTemperature={globalTemperature}
              globalParallelChunks={globalParallelChunks}
            />
          );
        })}
      </div>

      <button
        type="button"
        onClick={addConn}
        className="w-full rounded-sm border border-dashed border-border bg-surface-raised py-3 text-sm font-medium text-accent hover:bg-surface-highlight"
      >
        {t("settings.connections.add")}
      </button>
    </div>
  );
}

interface ConnectionCardProps {
  conn: LlmConnection;
  savedEndpoint: string;
  /** The provider or endpoint shown is another server than the saved key's, and waits for that server's key. */
  awaitingKey: boolean;
  onNewServer: (patch: Partial<NewServer>) => void;
  onKeyForNewServer: (apiKey: string) => void;
  onCancelNewServer: () => void;
  index: number;
  total: number;
  mode: LlmMode;
  isActive: boolean;
  expanded: boolean;
  onToggleExpanded: () => void;
  models: string[];
  loadingModels: boolean;
  testing: boolean;
  testResult: { ok: boolean; message: string } | undefined;
  showKey: boolean;
  onToggleShowKey: () => void;
  onSetActive: () => void;
  onPatch: (patch: Partial<LlmConnection>, how?: EditKind) => void;
  onChangeProvider: (provider: LlmProvider) => void;
  onMove: (dir: -1 | 1) => void;
  onRemove: () => void;
  onFetchModels: () => void;
  onTest: () => void;
  /** The global temperature setting, which applies while the connection sets none. */
  globalTemperature: string;
  /** The global parallel_chunks setting, which applies while the connection sets none. */
  globalParallelChunks: string;
}

/**
 * A single LLM connection.
 *
 * Split out of the `conns.map()` callback so each card can own hook state
 * (`useId` for the provider group and the model select) — the inline version
 * hand-rolled its inputs and lost label/`aria-describedby` linkage entirely.
 * The text inputs are now the shared `Field` primitive.
 */
function ConnectionCard({
  conn: c,
  savedEndpoint,
  awaitingKey,
  onNewServer,
  onKeyForNewServer,
  onCancelNewServer,
  index,
  total,
  mode,
  isActive,
  expanded,
  onToggleExpanded,
  models,
  loadingModels,
  testing,
  testResult,
  showKey,
  onToggleShowKey,
  onSetActive,
  onPatch,
  onChangeProvider,
  onMove,
  onRemove,
  onFetchModels,
  onTest,
  globalTemperature,
  globalParallelChunks,
}: ConnectionCardProps) {
  const isMobile = useIsMobile();
  const { t } = useTranslation();
  const bodyId = useId();
  const providerGroupId = useId();
  const modelSelectId = useId();
  const cutOffRetryId = useId();
  const temperatureId = useId();
  const temperatureHelpId = useId();

  const modelInput = useCommittedInput(c.model, (model) => onPatch({ model }));
  const temperatureInput = useCommittedInput(c.temperature === undefined ? "" : String(c.temperature), (typed) =>
    onPatch({ temperature: temperatureFromInput(typed) }),
  );

  const providerLabel = t(`settings.llmConnection.provider_${c.provider}`);
  const summary = `${providerLabel} · ${c.model || t("settings.connections.noModel")}`;

  return (
    <div className="space-y-3 rounded-md border border-border bg-surface-raised p-4">
      {/* Header row: active/enabled control, the disclosure summary, row actions */}
      <div className="flex items-center gap-2">
        {mode === "single" && (
          <label className="-ms-3 flex size-touch shrink-0 cursor-pointer items-center justify-center">
            <input
              type="radio"
              name="active-connection"
              checked={isActive}
              onChange={onSetActive}
              title={t("settings.connections.activeTitle")}
              aria-label={t("settings.connections.activeAria", { label: c.label })}
              className="h-4 w-4 accent-accent"
            />
          </label>
        )}
        <button
          type="button"
          onClick={onToggleExpanded}
          aria-expanded={expanded}
          aria-controls={bodyId}
          className="flex min-h-touch min-w-0 flex-1 items-center gap-2 rounded-sm px-1 text-left hover:bg-surface-highlight"
        >
          <Icon
            name="chevron-down"
            className={`shrink-0 text-faint transition-transform duration-fast ${expanded ? "rotate-180" : ""}`}
          />
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium text-text">
              {c.label || t("settings.connections.connectionName")}
            </span>
            {!expanded && <span className="block truncate text-xs text-faint">{summary}</span>}
          </span>
        </button>
        {mode !== "single" && (
          <label className="flex min-h-touch shrink-0 cursor-pointer items-center gap-2 text-xs text-muted">
            <input
              type="checkbox"
              checked={c.enabled}
              onChange={(e) => onPatch({ enabled: e.target.checked })}
              className="h-4 w-4 accent-accent"
            />
            {t("settings.connections.enabled")}
          </label>
        )}
        <RowActionsMenu
          items={[
            { label: t("settings.connections.moveUp"), onClick: () => onMove(-1), disabled: index === 0 },
            { label: t("settings.connections.moveDown"), onClick: () => onMove(1), disabled: index === total - 1 },
            { label: t("settings.connections.remove"), onClick: onRemove, danger: true },
          ]}
        />
      </div>

      {expanded && (
        <div id={bodyId} className="space-y-3">
          <Field
            label={t("settings.connections.connectionName")}
            value={c.label}
            onChange={(v) => onPatch({ label: v }, "typing")}
            placeholder={t("settings.connections.connectionName")}
          />

          {/* Provider */}
          <div>
            <span id={providerGroupId} className={labelCls}>
              {t("settings.connections.provider")}
            </span>
            <div
              role="group"
              aria-labelledby={providerGroupId}
              className="flex overflow-hidden rounded-sm border border-border"
            >
              {PROVIDERS.map((p) => (
                <button
                  type="button"
                  key={p}
                  onClick={() => onChangeProvider(p)}
                  aria-pressed={c.provider === p}
                  className={`flex-1 border-r border-border py-2 text-xs font-medium transition-colors last:border-r-0 min-h-touch md:min-h-0 ${
                    c.provider === p ? "bg-accent-soft text-accent" : "bg-surface text-muted hover:text-text"
                  }`}
                >
                  {t(`settings.llmConnection.provider_${p}`)}
                </button>
              ))}
            </div>
          </div>

          <div className={`grid gap-3 ${isMobile ? "grid-cols-1" : "grid-cols-2"}`}>
            {c.provider === "local" && (
              <CommittedField
                label={t("settings.connections.endpoint")}
                value={c.endpoint}
                onCommit={(v) => onNewServer({ endpoint: v })}
                onEscape={
                  awaitingKey
                    ? () => {
                        onCancelNewServer();
                        return savedEndpoint;
                      }
                    : undefined
                }
                placeholder={DEFAULT_LOCAL_ENDPOINT}
              />
            )}
            {awaitingKey ? (
              <SecretForNewServer
                label={t("settings.connections.newServerKey")}
                help={t(
                  c.provider === "local"
                    ? "settings.connections.newServerKeyHelpLocal"
                    : "settings.connections.newServerKeyHelp",
                )}
                required={c.provider !== "local"}
                onSave={onKeyForNewServer}
                onCancel={onCancelNewServer}
              />
            ) : (
              <div className="flex items-end gap-2">
                <div className="min-w-0 flex-1">
                  <CommittedField
                    label={
                      c.provider === "local"
                        ? t("settings.connections.apiKeyOptional")
                        : t("settings.connections.apiKey")
                    }
                    value={c.apiKey === REDACTED_SECRET ? "" : c.apiKey}
                    onCommit={(v) => onPatch({ apiKey: v })}
                    type={showKey ? "text" : "password"}
                    placeholder={
                      c.apiKey === REDACTED_SECRET
                        ? "••••••••"
                        : c.provider === "local"
                          ? t("settings.connections.apiKeyPlaceholderLocal")
                          : t("settings.connections.apiKeyPlaceholder")
                    }
                  />
                </div>
                <button
                  type="button"
                  onClick={onToggleShowKey}
                  aria-pressed={showKey}
                  aria-label={showKey ? t("settings.connections.hideApiKey") : t("settings.connections.showApiKey")}
                  className="flex min-h-touch shrink-0 items-center rounded-sm border border-border bg-surface px-3 text-xs text-muted hover:text-text"
                >
                  <Icon name={showKey ? "hide-secret" : "show-secret"} />
                </button>
              </div>
            )}
          </div>

          {/* Model */}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <label htmlFor={modelSelectId} className="text-xs font-medium text-muted">
                {t("settings.connections.model")}
              </label>
              <button
                type="button"
                onClick={onFetchModels}
                className="-my-2 inline-flex min-h-touch items-center text-xs text-accent"
              >
                {loadingModels ? t("common.loading") : t("settings.llmConnection.fetchModels")}
              </button>
            </div>
            {models.length > 0 ? (
              <Select id={modelSelectId} value={c.model} onChange={(value) => onPatch({ model: value })}>
                <option value="">{t("settings.llmConnection.selectModel")}</option>
                {models.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </Select>
            ) : (
              <input
                id={modelSelectId}
                {...modelInput}
                onChange={(e) => modelInput.onChange(e.target.value)}
                placeholder={t("settings.connections.modelPlaceholder")}
                className={selectCls}
              />
            )}
          </div>

          {c.provider === "local" && (
            <div>
              <label htmlFor={cutOffRetryId} className="mb-2 block text-xs font-medium text-muted">
                {t("settings.connections.cutOffRetry")}
              </label>
              <Select
                id={cutOffRetryId}
                value={c.cutOffRetryEffort ?? DEFAULT_CUT_OFF_RETRY_EFFORT}
                onChange={(value) => onPatch({ cutOffRetryEffort: value })}
              >
                <option value={CUT_OFF_RETRY_OFF}>{t("settings.connections.cutOffRetryOff")}</option>
                {REASONING_EFFORTS.map((effort) => (
                  <option key={effort} value={effort}>
                    {effort}
                  </option>
                ))}
              </Select>
              <p className="mt-1 text-xs leading-6 text-faint">{t("settings.connections.cutOffRetryHelp")}</p>
            </div>
          )}

          <div className={`grid gap-3 ${isMobile ? "grid-cols-1" : "grid-cols-2"}`}>
            <div>
              <label htmlFor={temperatureId} className={labelCls}>
                {t("settings.connections.temperature")}
              </label>
              <div className="flex items-center gap-2">
                <input
                  id={temperatureId}
                  type="number"
                  inputMode="decimal"
                  min={TEMPERATURE_RANGE.min}
                  max={TEMPERATURE_RANGE.max}
                  step={0.1}
                  {...temperatureInput}
                  onChange={(e) => temperatureInput.onChange(e.target.value)}
                  placeholder={t("settings.connections.temperaturePlaceholder", { value: globalTemperature })}
                  aria-describedby={temperatureHelpId}
                  className={`${selectCls} md:max-w-[160px]`}
                />
                {c.temperature !== undefined && (
                  <button
                    type="button"
                    onClick={() => onPatch({ temperature: undefined })}
                    className="min-h-touch shrink-0 rounded-sm border border-border bg-surface px-3 text-xs text-muted hover:text-text"
                  >
                    {t("settings.connections.temperatureClear")}
                  </button>
                )}
              </div>
              <p id={temperatureHelpId} className="mt-1 text-xs leading-6 text-faint">
                {t("settings.connections.temperatureHelp")}
              </p>
            </div>
            <ParallelChunksField
              value={c.parallelChunks}
              globalValue={globalParallelChunks}
              onChange={(parallelChunks) => onPatch({ parallelChunks })}
              connectionLabel={c.label || t("settings.connections.connectionName")}
              request={connectionRequest(c)}
              waitingForKey={awaitingKey}
            />
          </div>

          {/* Test */}
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onTest}
              className="min-h-touch rounded-sm border border-border bg-surface px-3 py-2 text-xs text-muted hover:text-text"
            >
              {testing ? t("settings.connections.testing") : t("settings.connections.test")}
            </button>
            {testResult && (
              <span className={`text-xs ${testResult.ok ? "text-success" : "text-danger"}`}>
                <Icon name={testResult.ok ? "done" : "error"} />
                {testResult.ok
                  ? testResult.message
                  : testResult.message.includes("ECONNREFUSED")
                    ? t("settings.connections.refused")
                    : testResult.message}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
