import { type ReactNode, useEffect, useId, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "../../i18n";
import { copyText } from "../../lib/clipboard";
import { LoadRegion } from "../../ui/QueryState";
import { ActionButton, Drawer } from "../../ui/primitives";
import type { YoutubeNotesFolder } from "../../types";
import { Banner } from "./parts";
import { API_EXAMPLES, curlCommand, type KnowledgeBaseShare, useKnowledgeBaseShare } from "./knowledge-base";

const REFERENCE_URL = "https://github.com/azuma24/subsmelt/blob/main/docs/second-brain.md";
const COPIED_FOR_MS = 2000;
const KB = "youtube.knowledgeBase";

export function KnowledgeBaseGuideButton({ variant = "link" }: { variant?: "link" | "button" }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const label = t(`${KB}.guideOpen`);
  return (
    <>
      {variant === "button" ? (
        <ActionButton variant="ghost" size="sm" onClick={() => setOpen(true)}>
          {label}
        </ActionButton>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="min-h-touch text-left text-xs font-medium text-accent underline-offset-4 hover:underline"
        >
          {label}
        </button>
      )}
      <Drawer open={open} onClose={() => setOpen(false)} title={t(`${KB}.guide.title`)} width="max-w-xl">
        {open && <KnowledgeBaseGuide origin={window.location.origin} />}
      </Drawer>
    </>
  );
}

export function SharedPlaylists({ share, linked = false }: { share: KnowledgeBaseShare; linked?: boolean }) {
  const { t } = useTranslation();
  if (share.kind !== "shared") {
    return (
      <div className="space-y-1 rounded-sm border border-dashed border-border px-3 py-3 text-sm leading-6 text-muted">
        <p>{t(share.kind === "no-playlists" ? `${KB}.noPlaylists` : `${KB}.noneShared`)}</p>
        {linked && (
          <Link to="/youtube" className="inline-flex min-h-touch items-center font-medium text-accent hover:underline">
            {t(`${KB}.openYoutube`)}
          </Link>
        )}
      </div>
    );
  }
  const rowCls = "flex min-h-touch flex-col justify-center px-3 py-2";
  return (
    <ul className="divide-y divide-border overflow-hidden rounded-sm border border-border">
      {share.playlists.map((playlist) => {
        const row = (
          <>
            <span className="break-words text-sm font-medium text-text">{playlist.title}</span>
            <span className="break-words text-xs leading-5 text-muted">
              <span className="font-mono">{playlist.folder}/</span> ·{" "}
              {t(`${KB}.noteCount`, { count: playlist.savedNotes })}
            </span>
            {playlist.folderWithheld && (
              <span className="text-xs leading-5 text-warning">
                <span aria-hidden="true">! </span>
                {t(`${KB}.folderWithheld`)}
              </span>
            )}
          </>
        );
        return (
          <li key={playlist.id}>
            {linked ? (
              <Link
                to={`/youtube?playlist=${encodeURIComponent(playlist.id)}`}
                className={`${rowCls} hover:bg-surface-raised`}
              >
                {row}
              </Link>
            ) : (
              <div className={rowCls}>{row}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function NotesFolderLine({ folder }: { folder: YoutubeNotesFolder }) {
  const { t } = useTranslation();
  const [tone, glyph, text] = folder.writable
    ? ["text-success", "✓", t("settings.youtube.notesWritable")]
    : ["text-warning", "!", t(folder.exists ? "settings.youtube.notesReadOnly" : "settings.youtube.notesMissing")];
  return (
    <div className="space-y-1">
      <p className="flex flex-wrap items-baseline gap-x-2 text-xs leading-5 text-muted">
        {t("settings.youtube.notesFolder")}
        <code className="[overflow-wrap:anywhere] font-mono text-text">{folder.path}</code>
      </p>
      <p className={`text-xs leading-5 ${tone}`}>
        <span aria-hidden="true">{glyph} </span>
        {text}
      </p>
    </div>
  );
}

function CopyCommand({ label, command }: { label: ReactNode; command: string }) {
  const { t } = useTranslation();
  const labelId = useId();
  const buttonId = useId();
  const [result, setResult] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (result !== "copied") return;
    const timer = setTimeout(() => setResult("idle"), COPIED_FOR_MS);
    return () => clearTimeout(timer);
  }, [result]);
  const copy = async () => setResult((await copyText(command)).ok ? "copied" : "failed");
  return (
    <li className="space-y-1">
      <p id={labelId} className="text-xs leading-5 text-muted">
        {label}
      </p>
      <div className="flex items-stretch overflow-hidden rounded-sm border border-border bg-surface-raised">
        <code className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere] px-3 py-2 font-mono text-xs leading-6 text-text">
          {command}
        </code>
        <button
          id={buttonId}
          type="button"
          onClick={() => void copy()}
          aria-labelledby={`${buttonId} ${labelId}`}
          className="min-h-touch min-w-20 shrink-0 border-l border-border px-3 text-xs font-medium text-accent hover:bg-surface-highlight"
        >
          {result === "copied" ? t(`${KB}.guide.copied`) : t(`${KB}.guide.copy`)}
        </button>
      </div>
      <p role="status" className={result === "failed" ? "text-xs leading-5 text-danger" : "sr-only"}>
        {result === "failed" ? t(`${KB}.guide.copyFailed`) : result === "copied" ? t(`${KB}.guide.copied`) : ""}
      </p>
    </li>
  );
}

function BacktickCode({ text }: { text: string }) {
  return (
    <>
      {text.split("`").map((part, i) =>
        i % 2 === 1 ? (
          <code
            key={i}
            className="[overflow-wrap:anywhere] rounded-sm bg-surface-raised px-1 font-mono text-xs text-text"
          >
            {part}
          </code>
        ) : (
          part
        ),
      )}
    </>
  );
}

function GuideSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold text-text">{title}</h3>
      {children}
    </section>
  );
}

function SharedSkeleton() {
  return (
    <div className="space-y-2" aria-hidden="true">
      {[0, 1].map((i) => (
        <div key={i} className="space-y-2 rounded-sm border border-border px-3 py-3">
          <div className="h-3 w-1/2 rounded-sm bg-surface-highlight" />
          <div className="h-3 w-1/3 rounded-sm bg-surface-raised" />
        </div>
      ))}
    </div>
  );
}

export function KnowledgeBaseGuide({ origin }: { origin: string }) {
  const { t } = useTranslation();
  const { state, share, folder, retry } = useKnowledgeBaseShare();
  const g = (key: string, options?: Record<string, unknown>) => t(`${KB}.guide.${key}`, options);
  const coded = (key: string, options?: Record<string, unknown>) => <BacktickCode text={g(key, options)} />;
  return (
    <div className="space-y-6 text-sm leading-6 text-muted">
      <p>{g("intro")}</p>

      <GuideSection title={g("nowTitle")}>
        <LoadRegion
          state={state}
          label={g("nowTitle")}
          skeleton={<SharedSkeleton />}
          loadFailed={(message) => g("loadFailed", { message })}
          refreshFailed={(message) => g("refreshFailed", { message })}
          onRetry={retry}
          className="space-y-3"
        >
          {share && <SharedPlaylists share={share} />}
          {folder && <NotesFolderLine folder={folder} />}
        </LoadRegion>
      </GuideSection>

      <GuideSection title={g("filesTitle")}>
        <p>{coded("filesBody", { path: folder?.path ?? "…" })}</p>
        <p>{g("filesWarn")}</p>
        <p className="text-xs leading-5 text-faint">{g("filesFits")}</p>
      </GuideSection>

      <GuideSection title={g("apiTitle")}>
        <p>{g("apiBody")}</p>
        <p className="flex flex-wrap items-baseline gap-x-2 text-xs leading-5">
          {g("baseUrl")}
          <code className="[overflow-wrap:anywhere] font-mono text-text">{origin}/api/youtube</code>
        </p>
        <ul className="space-y-3">
          {API_EXAMPLES.map((example) => (
            <CopyCommand
              key={example.key}
              label={coded(`example.${example.key}`)}
              command={curlCommand(origin, example.path)}
            />
          ))}
        </ul>
        <p className="text-xs leading-5 text-faint">{g("apiFits")}</p>
      </GuideSection>

      <GuideSection title={g("syncTitle")}>
        <ol className="list-decimal space-y-2 pl-5">
          {(["step1", "step2", "step3", "step4"] as const).map((step) => (
            <li key={step}>{coded(step)}</li>
          ))}
        </ol>
      </GuideSection>

      <GuideSection title={g("offTitle")}>
        <p>{coded("offBody")}</p>
      </GuideSection>

      <Banner tone="warn" role="status" title={g("securityTitle")}>
        {coded("securityBody")}
      </Banner>

      <a
        href={REFERENCE_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex min-h-touch items-center font-medium text-accent underline-offset-4 hover:underline"
      >
        {g("reference")} ↗
      </a>
    </div>
  );
}
