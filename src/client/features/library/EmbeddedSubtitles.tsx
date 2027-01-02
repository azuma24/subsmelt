import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import * as api from "../../api";
import { useMutationWithInvalidation } from "../../hooks";
import { useTranslation } from "../../i18n";
import { getErrorMessage } from "../../lib";
import { ActionButton } from "../../ui/primitives";
import { Icon } from "../../ui/Icon";
import { InlineError } from "../../ui/QueryState";
import { EmbeddedTrackRow } from "./EmbeddedTrackRow";

const NONE: ReadonlySet<number> = new Set();

/** The subtitle tracks inside a video: what each holds, and extracting, previewing and translating them. */
export function EmbeddedSubtitles({ videoPath }: { videoPath: string }) {
  const { t } = useTranslation();
  const listId = useId();
  const [expanded, setExpanded] = useState(false);
  return (
    <section className="space-y-3">
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
        aria-controls={listId}
        className="inline-flex min-h-touch items-center gap-2 rounded-sm border border-border bg-surface px-3 text-sm font-medium text-text transition-colors duration-fast hover:bg-surface-raised"
      >
        <Icon
          name="chevron-right"
          size={16}
          className={`text-muted transition-transform duration-fast ${expanded ? "rotate-90" : ""}`}
        />
        {t("library.embedded.find")}
      </button>
      <div id={listId} hidden={!expanded}>
        {expanded && <TrackList videoPath={videoPath} />}
      </div>
    </section>
  );
}

function TrackList({ videoPath }: { videoPath: string }) {
  const { t } = useTranslation();
  const [picked, setPicked] = useState<ReadonlySet<number>>(NONE);
  const probe = useQuery({
    queryKey: ["embedded-subtitles", videoPath],
    queryFn: ({ signal }) => api.getEmbeddedSubtitles(videoPath, { signal }),
    refetchOnWindowFocus: false,
    retry: false,
  });
  const rescan = useMutationWithInvalidation(() => api.getEmbeddedSubtitles(videoPath, { fresh: true }));
  const extract = useMutationWithInvalidation(api.extractTracks);
  const cancel = useMutationWithInvalidation(api.cancelExtractions);
  const { refetch } = probe;
  const reload = () => {
    setPicked(NONE);
    extract.reset();
    rescan.mutate(undefined, { onSettled: () => void refetch() });
  };

  if (probe.isPending)
    return (
      <p role="status" className="text-sm text-muted">
        {t("library.embedded.loading")}
      </p>
    );
  if (probe.isError || rescan.isError)
    return (
      <InlineError
        message={getErrorMessage(rescan.error ?? probe.error)}
        onRetry={reload}
        retrying={probe.isFetching || rescan.isPending}
      />
    );

  const { tracks, revision, writable, extraction } = probe.data;
  const free = tracks.filter((track) => track.format && track.fileState === "free").map((track) => track.index);
  const chosen = free.filter((index) => picked.has(index));
  const working = extraction !== null && extraction.state !== "error";
  const start = (indexes: number[]) =>
    extract.mutate(
      { videoPath, revision, indexes },
      {
        onSuccess: () => {
          setPicked(NONE);
          void refetch();
        },
      },
    );
  const toggle = (index: number) => {
    const next = new Set(picked);
    if (!next.delete(index)) next.add(index);
    setPicked(next);
  };

  return (
    <div className="space-y-3">
      {!writable && free.length > 0 && <p className="text-sm text-warning">{t("library.embedded.notWritable")}</p>}
      {tracks.length === 0 ? (
        <p role="status" className="text-sm text-muted">
          {t("library.embedded.none")}
        </p>
      ) : (
        <ul aria-label={t("library.embedded.find")} className="divide-y divide-border rounded-md border border-border">
          {tracks.map((track) => (
            <EmbeddedTrackRow
              key={track.index}
              videoPath={videoPath}
              revision={revision}
              track={track}
              picked={picked.has(track.index)}
              canExtract={writable && !working}
              canTranslate={writable || track.fileState === "extracted"}
              onToggle={() => toggle(track.index)}
            />
          ))}
        </ul>
      )}
      {extraction?.state === "error" && !extract.isPending && (
        <p role="alert" className="text-sm text-danger [overflow-wrap:anywhere]">
          {t("library.embedded.failed", { error: extraction.error ?? "" })}
        </p>
      )}
      {extract.isError && (
        <p role="alert" className="text-sm text-danger">
          {getErrorMessage(extract.error)}
        </p>
      )}
      <div role="status" className="text-sm text-muted empty:hidden">
        {working && t(extraction.state === "running" ? "library.embedded.running" : "library.embedded.waiting")}
      </div>
      <div className="flex flex-wrap gap-2">
        {working ? (
          <ActionButton
            variant="danger"
            size="sm"
            busy={cancel.isPending}
            onClick={() => cancel.mutate(videoPath, { onSuccess: () => void refetch() })}
          >
            {t("library.embedded.cancel")}
          </ActionButton>
        ) : (
          free.length > 0 &&
          writable && (
            <>
              <ActionButton
                variant={chosen.length === 0 ? "ghost" : "primary"}
                size="sm"
                disabled={chosen.length === 0}
                busy={extract.isPending}
                onClick={() => start(chosen)}
              >
                {chosen.length === 0
                  ? t("library.embedded.extractSelected")
                  : t("library.embedded.extractCount", { count: chosen.length })}
              </ActionButton>
              {free.length > 1 && (
                <ActionButton variant="ghost" size="sm" busy={extract.isPending} onClick={() => start(free)}>
                  {t("library.embedded.extractAll")}
                </ActionButton>
              )}
            </>
          )
        )}
        <ActionButton variant="ghost" size="sm" busy={rescan.isPending} onClick={reload}>
          <Icon name="retry" size={16} />
          {t("library.embedded.rescan")}
        </ActionButton>
      </div>
    </div>
  );
}
