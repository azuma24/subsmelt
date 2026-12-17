import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { once } from "node:events";
import { test, expect } from "./fixtures";
import { post } from "./settings-helpers";

/** An address where nothing listens, as a Whisper backend that is switched off. */
async function closedAddress(): Promise<string> {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as net.AddressInfo;
  server.close();
  await once(server, "close");
  return `http://127.0.0.1:${port}`;
}

test("while transcription waits for a Whisper backend that is off, the band and the sidebar say so with the cause", async ({
  page,
  app,
}) => {
  const backend = await closedAddress();
  expect((await post(app, { transcription_enabled: "1", transcription_backend_url: backend })).ok).toBe(true);
  const video = path.join(app.directories.media, "Serenity talk.mkv");
  fs.writeFileSync(video, "video");
  const queued = await fetch(`${app.url}/api/transcribe/work`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ inputs: [{ kind: "file", input: video, request: { postAction: "transcribe_only" } }] }),
  });
  expect(queued.status).toBe(202);

  await page.goto(app.url);
  const band = page.getByRole("region", { name: "Waiting for Whisper backend" });
  await expect(band).toBeVisible();
  await expect(band).toContainText("Connection refused: the service is off or the port is wrong");
  await expect(band).toContainText("ECONNREFUSED");
  await expect(band).toContainText(/next try \d/);

  const sidebar = page.getByRole("navigation").first();
  await expect(sidebar).toContainText("Waiting for Whisper backend");
  await expect(sidebar).not.toContainText("Queue idle");

  const work = (await (await fetch(`${app.url}/api/transcribe/work`)).json()) as { items: { status: string }[] };
  expect(work.items.map((item) => item.status)).toEqual(["queued"]);
});

test("a Convert batch that waits for an LLM connection shows the wait and can be cancelled from the Convert page", async ({
  page,
  app,
}) => {
  test.setTimeout(120_000);
  const away = await closedAddress();
  const connection = {
    id: "away",
    label: "Away host",
    provider: "local",
    endpoint: `${away}/v1`,
    model: "m",
    apiKey: "",
    enabled: true,
    order: 0,
  };
  expect((await post(app, { llm_connections: JSON.stringify([connection]), active_connection_id: "away" })).ok).toBe(
    true,
  );
  const created = await fetch(`${app.url}/api/convert/batches`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      files: [{ name: "Serenity.srt", content: "1\n00:00:01,000 --> 00:00:02,000\nHi\n", skip: false }],
      targetFormat: "srt",
      translate: true,
      targetLang: "German",
      targetCode: "de",
    }),
  });
  expect(created.status).toBe(202);
  const { id } = (await created.json()) as { id: string };
  await expect
    .poll(
      async () => ((await (await fetch(`${app.url}/api/convert/batches/${id}`)).json()) as { status: string }).status,
      {
        timeout: 90_000,
      },
    )
    .toBe("waiting_connection");

  await page.goto(app.url);
  const band = page.getByRole("region", { name: "Waiting for an LLM connection" });
  await expect(band).toContainText("Convert batches wait for it too");
  await band.getByRole("link", { name: "Open Convert" }).click();

  const panel = page.getByRole("status").filter({ hasText: "It continues once a connection answers" });
  await expect(panel).toContainText("Waiting for an LLM connection");
  await panel.getByRole("button", { name: "Cancel batch" }).click();
  await expect(panel).toHaveCount(0);
  expect((await fetch(`${app.url}/api/convert/batches/${id}`)).status).toBe(404);
  const status = (await (await fetch(`${app.url}/api/queue/status`)).json()) as { dependencyWaits: unknown[] };
  expect(status.dependencyWaits).toEqual([]);
});
