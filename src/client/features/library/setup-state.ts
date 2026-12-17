import { str } from "../../lib/settings-value";
import type { Job, ScannedFile, Task } from "../../types";

/** A read-only Library preview can discover media before a scan queues anything. */
export function setupState(
  settings: Record<string, unknown> | undefined,
  tasks: Task[] | undefined,
  jobs: Job[] | undefined,
  files: ScannedFile[] | undefined,
) {
  const scanned = str(settings?.media_scanned) === "1" || Boolean(jobs?.length);
  const previewOnly = !scanned && Boolean(files?.length);
  return {
    connection: settings?._llm_configured === true,
    targets: Boolean(tasks?.some((task) => task.enabled === 1)),
    media: scanned || previewOnly,
    previewOnly,
  };
}
