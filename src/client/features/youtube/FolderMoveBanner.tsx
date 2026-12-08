import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import * as api from "../../api";
import { useYoutubeFolderMoveQuery } from "../../hooks/queries";
import { useTranslation, type TFunction } from "../../i18n";
import { getErrorMessage } from "../../lib";
import type { YoutubeFinishAsFoundPlan, YoutubeFolderMoveReport, YoutubePlaylist } from "../../types";
import { Icon } from "../../ui/Icon";
import { ActionButton } from "../../ui/primitives";
import { useConfirm } from "../../ui/ConfirmModal";
import { useToast } from "../../ui/Toast";
import { FinishAsFoundDialog } from "./FinishAsFoundDialog";
import { asFoundBlockedText, forgetBlockedText, outcomeErrorText } from "./folder-move-text";
import { NamedFileList } from "./parts";
import { useFolderMoveProgress } from "./useFolderMoveProgress";

interface FolderMoveBannerProps {
  playlist: YoutubePlaylist;
  /** Called with the playlist's folder once the move ended by any way out, after the banner has gone. */
  onSettled?: (folder: string) => void;
}

type Stopped = NonNullable<YoutubePlaylist["folderMove"]>;
type Ending = "finish" | "asFound" | "forget";

/** Finish move, Finish with what is there and Forget this move: each request, what it tells the person, and where focus goes. */
function useMoveEndings({ playlist, onSettled }: FolderMoveBannerProps) {
  const { t } = useTranslation();
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<Ending | null>(null);
  const [asFound, setAsFound] = useState<{ plan: YoutubeFinishAsFoundPlan; changed: boolean } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [settled, setSettled] = useState(false);
  const failureRef = useRef<HTMLParagraphElement>(null);

  // A later move of this playlist that stops shows its own banner.
  useEffect(() => {
    if (!playlist.folderMove) setSettled(false);
  }, [playlist.folderMove]);

  const end = async (
    kind: Ending,
    request: () => Promise<api.YoutubeFolderMoveOutcome>,
    done: (folder: string) => string,
  ) => {
    if (busy) return;
    setBusy(kind);
    setFailure(null);
    const outcome = await request().catch(
      (error): api.YoutubeFolderMoveOutcome => ({
        ok: false,
        error: getErrorMessage(error),
      }),
    );
    void queryClient.invalidateQueries({ queryKey: ["youtube"] });
    // Synchronous, so a closing dialog has handed focus back to its opener before focus moves on.
    if (outcome.ok) {
      flushSync(() => {
        setBusy(null);
        setAsFound(null);
        setSettled(true);
      });
      addToast(done(outcome.playlist.folder), "success");
      onSettled?.(outcome.playlist.folder);
      return;
    }
    const replan = outcome.code === "move_changed" ? outcome.report?.asFound : null;
    if (replan && !asFoundBlockedText(t, replan)) {
      setBusy(null);
      setAsFound({ plan: replan, changed: true });
      return;
    }
    flushSync(() => {
      setBusy(null);
      setAsFound(null);
      setFailure(outcomeErrorText(t, outcome));
    });
    failureRef.current?.focus();
  };

  const finish = () =>
    void end(
      "finish",
      () => api.finishYoutubeFolderMove(playlist.id),
      (folder) => t("youtube.folderMove.stopped.finished", { folder }),
    );

  const openAsFound = (plan: YoutubeFinishAsFoundPlan) => {
    setFailure(null);
    setAsFound({ plan, changed: false });
  };

  const confirmAsFound = () => {
    if (!asFound) return;
    const { token } = asFound.plan;
    void end(
      "asFound",
      () => api.finishYoutubeFolderMoveAsFound(playlist.id, token),
      (folder) => t("youtube.folderMove.stopped.asFound.done", { folder }),
    );
  };

  const forget = async () => {
    const ok = await confirm({
      title: t("youtube.folderMove.stopped.forget.title"),
      message: t("youtube.folderMove.stopped.forget.message", { folder: playlist.folder }),
      confirmLabel: t("youtube.folderMove.stopped.forget.action"),
      danger: true,
    });
    if (ok)
      await end(
        "forget",
        () => api.forgetYoutubeFolderMove(playlist.id),
        () => t("youtube.folderMove.stopped.forget.done"),
      );
  };

  return {
    busy,
    asFound,
    failure,
    failureRef,
    settled,
    finish,
    openAsFound,
    confirmAsFound,
    cancelAsFound: () => setAsFound(null),
    forget,
  };
}

type Endings = ReturnType<typeof useMoveEndings>;

interface Choice {
  key: Ending | "check";
  label: string;
  variant: "primary" | "danger" | "ghost";
  /** What it does, or why it cannot run now. */
  text: string;
  blocked: boolean;
  onClick: () => void;
}

/**
 * The ways out the report allows, each saying what it does. Finish move, when it can complete the move.
 * Otherwise Finish with what is there, Forget this move and Check again, each disabled with its reason
 * when the disk rules it out; Forget this move also stays beside Finish move when the disk allows it.
 */
function choicesOf(
  t: TFunction,
  stopped: Stopped,
  folder: string,
  report: YoutubeFolderMoveReport,
  endings: Endings,
  checkAgain: () => void,
): Choice[] {
  const choices: Choice[] = [];
  const { from, to } = stopped;
  if (report.canFinish) {
    const left = (report.files?.old ?? 0) + (report.files?.linked ?? 0);
    choices.push({
      key: "finish",
      label: t(
        endings.busy === "finish" ? "youtube.folderMove.stopped.finishing" : "youtube.folderMove.stopped.finish",
      ),
      variant: "primary",
      text:
        left > 0
          ? t("youtube.folderMove.stopped.choice.finish", { count: left, from, to })
          : t("youtube.folderMove.stopped.choice.finishMoved", { to }),
      blocked: false,
      onClick: endings.finish,
    });
  }
  const plan = report.asFound;
  if (!report.canFinish && plan) {
    const why = asFoundBlockedText(t, plan);
    choices.push({
      key: "asFound",
      label: t("youtube.folderMove.stopped.asFound.action"),
      variant: "danger",
      text:
        why ?? t("youtube.folderMove.stopped.choice.asFound", { from, to, label: t("youtube.status.filesMissing") }),
      blocked: why !== null,
      onClick: () => endings.openAsFound(plan),
    });
  }
  const forgetWhy = forgetBlockedText(t, report.forget);
  if (!report.canFinish || !forgetWhy)
    choices.push({
      key: "forget",
      label: t("youtube.folderMove.stopped.forget.action"),
      variant: "danger",
      text: forgetWhy ?? t("youtube.folderMove.stopped.choice.forget", { folder }),
      blocked: forgetWhy !== null,
      onClick: () => void endings.forget(),
    });
  if (!report.canFinish)
    choices.push({
      key: "check",
      label: t("youtube.folderMove.stopped.checkAgain"),
      variant: "ghost",
      text: t("youtube.folderMove.stopped.choice.checkAgain"),
      blocked: false,
      onClick: checkAgain,
    });
  return choices;
}

function ChoiceList({ choices, busy, checking }: { choices: Choice[]; busy: Ending | null; checking: boolean }) {
  const id = useId();
  return (
    <ul className="grid gap-4 border-t border-danger-line pt-3 sm:grid-cols-[auto_1fr] sm:gap-x-4 sm:gap-y-3">
      {choices.map((choice) => (
        <li key={choice.key} className="grid gap-1 sm:col-span-2 sm:grid-cols-subgrid sm:gap-x-4">
          <ActionButton
            size="sm"
            variant={choice.variant}
            onClick={choice.onClick}
            busy={choice.key === busy || (choice.key === "check" && checking)}
            disabled={choice.blocked || (busy !== null && choice.key !== busy)}
            describedBy={`${id}-${choice.key}`}
            className="justify-self-start sm:justify-self-stretch"
          >
            {choice.label}
          </ActionButton>
          <p id={`${id}-${choice.key}`} className="text-xs leading-5 text-muted [overflow-wrap:anywhere] sm:pt-3">
            {choice.text}
          </p>
        </li>
      ))}
    </ul>
  );
}

/** Stands in for the report's lines and its first way out while the disk is read. */
function ReportSkeleton() {
  const bar = "rounded-sm bg-danger-line motion-safe:animate-pulse";
  return (
    <div aria-hidden="true" className="space-y-2">
      <div className={`h-4 w-3/4 ${bar}`} />
      <div className={`h-4 w-1/2 ${bar}`} />
      <div className={`mt-3 h-11 w-36 ${bar}`} />
    </div>
  );
}

/** What keeps Finish move from completing the move: each state the disk shows, with its files by name. */
function StoppedByList({ stopped, report }: { stopped: Stopped; report: YoutubeFolderMoveReport }) {
  const { t } = useTranslation();
  return (
    <div className="space-y-3">
      <p>{t("youtube.folderMove.stopped.stuck")}</p>
      {report.stoppedBy.map(({ state, files }) => (
        <NamedFileList
          key={state}
          files={files}
          label={t(`youtube.folderMove.stopped.state.${state}`, {
            count: files.count,
            from: stopped.from,
            to: stopped.to,
          })}
        />
      ))}
    </div>
  );
}

function FailureMessage({ text, focusRef }: { text: string; focusRef: RefObject<HTMLParagraphElement | null> }) {
  return (
    <p ref={focusRef} tabIndex={-1} role="alert" className="flex items-start gap-2 rounded-sm text-danger">
      <Icon name="error" className="mt-1 shrink-0" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
    </p>
  );
}

/**
 * Says that a move of the playlist's folder has not finished and, read from the disk now, why and what each
 * way out would do: Finish move completes a move the disk proves; Finish with what is there ends it with the
 * files as they are; Forget this move ends it without moving a file.
 */
export function FolderMoveBanner(props: FolderMoveBannerProps) {
  const { playlist } = props;
  const { t } = useTranslation();
  const titleId = useId();
  const endings = useMoveEndings(props);
  const stopped = playlist.folderMove;
  const progress = useFolderMoveProgress(playlist.id);
  const ending = endings.busy === "finish" || endings.busy === "asFound";
  const running = (ending ? progress : null) ?? stopped?.running ?? null;
  const query = useYoutubeFolderMoveQuery(playlist.id, Boolean(stopped) && !running && !endings.settled);
  if (!stopped || endings.settled) return null;

  const report = query.data;
  const loading = !report && !query.isError;
  const loadError = query.isError
    ? t("youtube.folderMove.stopped.loadFailed", { error: getErrorMessage(query.error) })
    : null;
  const held = t("youtube.folderMove.stopped.held");
  const files = report?.files;
  const where = files
    ? t("youtube.folderMove.stopped.where", {
        to: stopped.to,
        from: stopped.from,
        moved: files.new,
        total: files.total,
        waiting: files.old + files.linked,
      })
    : null;
  const checkAgain = () => void query.refetch();

  let summary: ReactNode;
  if (running) summary = t("youtube.folderMove.progress", { done: running.done, total: running.total });
  else if (loading) summary = <span className="sr-only">{t("youtube.folderMove.stopped.checking")}</span>;
  else if (!report) summary = held;
  else if (!report.readable) summary = `${t("youtube.folderMove.stopped.unreadable")} ${held}`;
  else summary = `${where} ${held}`;

  const choices =
    report && !(running && !ending) ? choicesOf(t, stopped, playlist.folder, report, endings, checkAgain) : [];

  return (
    <section
      aria-labelledby={titleId}
      aria-busy={loading}
      className="rounded-md border border-danger-line bg-danger-soft px-4 py-3 text-danger"
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className="mt-1 flex h-5 min-w-6 shrink-0 items-center justify-center rounded-full border border-current px-1 text-xs font-semibold"
        >
          ✕
        </span>
        <div className="min-w-0 flex-1 space-y-3 text-sm leading-6 text-text">
          <p role="alert">
            <strong id={titleId} className="font-semibold">
              {t("youtube.folderMove.stopped.title")}
            </strong>{" "}
            {summary}
          </p>
          {loading && !running && <ReportSkeleton />}
          {loadError && (
            <p role="alert" className="text-danger [overflow-wrap:anywhere]">
              {loadError}
            </p>
          )}
          {loadError && !report && (
            <ActionButton variant="ghost" size="sm" onClick={checkAgain} busy={query.isFetching}>
              {t("youtube.folderMove.stopped.checkAgain")}
            </ActionButton>
          )}
          {report && !report.readable && report.error && (
            <p className="text-xs leading-5 text-muted [overflow-wrap:anywhere]">
              {t("youtube.folderMove.stopped.detail", { error: report.error })}
            </p>
          )}
          {report?.readable && !report.canFinish && !running && <StoppedByList stopped={stopped} report={report} />}
          {endings.failure && <FailureMessage text={endings.failure} focusRef={endings.failureRef} />}
          {choices.length > 0 && <ChoiceList choices={choices} busy={endings.busy} checking={query.isFetching} />}
        </div>
      </div>
      {endings.asFound && (
        <FinishAsFoundDialog
          plan={endings.asFound.plan}
          to={stopped.to}
          changed={endings.asFound.changed}
          busy={endings.busy === "asFound"}
          onConfirm={endings.confirmAsFound}
          onCancel={endings.cancelAsFound}
        />
      )}
    </section>
  );
}
