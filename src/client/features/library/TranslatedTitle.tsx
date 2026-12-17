import { useQuery } from "@tanstack/react-query";
import * as api from "../../api";

interface TranslatedTitleProps {
  jobId: number;
  /** Only a finished job with a missing title sends null. */
  saved: string | null | undefined;
}

export function TranslatedTitle({ jobId, saved }: TranslatedTitleProps) {
  const asked = useQuery({
    queryKey: ["job-title", jobId],
    queryFn: () => api.translateJobTitle(jobId),
    enabled: saved === null,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  const title = saved === null ? asked.data?.title : saved;
  if (title) return <p className="break-words text-sm text-muted [overflow-wrap:anywhere]">{title}</p>;
  if (saved === null && asked.isPending)
    return <span aria-hidden="true" className="my-1 block h-3 w-48 max-w-full rounded-sm bg-surface-highlight" />;
  return null;
}
