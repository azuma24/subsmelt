import { z } from "zod";
import type { LemonadeDownload } from "../../shared/transcription.js";
import { fetchJsonWithTimeout, SHORT_REQUEST_TIMEOUT_MS, throwBackendError } from "./http-shared.js";
import { fetchLemonadeHealth } from "./lemonade.js";
import { endpoint } from "./scribecrate.js";

const bytes = z.number().nonnegative().catch(0);
const job = z.object({
  id: z.string(),
  model_name: z.string(),
  status: z.string(),
  running: z.boolean().default(false),
  cumulative_bytes_downloaded: bytes,
  total_download_size: bytes,
});

const stopped: Record<string, LemonadeDownload["status"]> = {
  completed: "completed",
  cancelled: "cancelled",
  paused: "cancelled",
};

/** Lemonade keeps a cancelled job "running" until its transfer has stopped. */
function status({ running, status }: z.infer<typeof job>): LemonadeDownload["status"] {
  if (running) return status === "downloading" ? "downloading" : "cancelling";
  return stopped[status] ?? "failed";
}

/**
 * Lemonade owns the download, so it carries on when the page or SubSmelt
 * closes, and a cancelled one resumes from the part it already has.
 */
export function lemonadeDownloads(backendUrl: string, token?: string) {
  const { api, headers } = endpoint(backendUrl, token, "Lemonade");
  const call = async (path: string, body?: object) => {
    const { response, body: reply } = await fetchJsonWithTimeout(
      api + path,
      {
        redirect: "error",
        headers: { ...headers, ...(body && { "content-type": "application/json" }) },
        ...(body && { method: "POST", body: JSON.stringify(body) }),
      },
      SHORT_REQUEST_TIMEOUT_MS,
      "Lemonade download",
    );
    if (response.status === 404)
      throwBackendError({ message: "This Lemonade version cannot report downloads. Update Lemonade." }, 404);
    if (!response.ok) throwBackendError({}, response.status);
    return reply;
  };
  const find = async (model: string) => {
    const jobs = z.array(z.unknown()).safeParse(await call("/downloads"));
    if (!jobs.success) throw new Error("Invalid Lemonade download list.");
    // The list also holds other apps' downloads, in shapes that may differ.
    return jobs.data.map((entry) => job.safeParse(entry).data).find((entry) => entry?.model_name === model);
  };
  const get = async (model: string): Promise<LemonadeDownload | null> => {
    const found = await find(model);
    if (!found) return null;
    return {
      status: status(found),
      downloadedBytes: found.cumulative_bytes_downloaded,
      totalBytes: found.total_download_size,
    };
  };
  return {
    get,
    async start(model: string) {
      // Lemonade can also fetch chat models of 100 GB. Offer it only its own speech models.
      const health = await fetchLemonadeHealth(backendUrl, undefined, token);
      if (!health.capabilities?.models?.includes(model))
        throw new Error(`Lemonade has no speech model named ${model}.`);
      await call("/pull", { model_name: model, stream: true, subscribe: false });
      return get(model);
    },
    async cancel(model: string) {
      const found = await find(model);
      if (found?.running) await call("/downloads/control", { id: found.id, action: "cancel" });
      return get(model);
    },
  };
}
