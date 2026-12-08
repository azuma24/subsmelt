import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import type { AppFixture } from "./fixtures";

/** The first file name the Library lists in name order, so a test can wait for real rows. */
export const FIRST_FILE = "000 AnKor Field Notes";
export const PLAYLIST_IDS = ["PL-Smx9IA029hG4XKsjwo6psQhtDfsosa8", "PLw1dthMatrixSeriesLongTitleCheck0"] as const;

const FILE_COUNT = 200;
// Nothing listens on the discard port: Speech-to-text is set up but its backend is down.
const UNREACHABLE_BACKEND = "http://127.0.0.1:9";
const VIDEOS_PER_PLAYLIST = 60;
const LATIN_TITLE =
  "Serenity Engineering Deep Dive into Redundant Gateways, Failover Policies and Multi-Site Routing Tables";
/** As long as YouTube lets a playlist title be. */
export const FIRST_PLAYLIST_TITLE = `${LATIN_TITLE} for Campus Networks — Complete 2026 Edition`;
/** How many of the first playlist's videos wait for their upload date to be confirmed. */
export const UNCONFIRMED_DATES = 5;
const CJK_TITLE = "宁静工程深度解析跨多个站点配置冗余网关与故障切换策略的完整实践指南第十二集完整版本";
const LONG_ERROR =
  "The translation provider closed the connection before it sent a complete response; the request will be retried with a smaller batch once the provider answers again.";

function fileName(index: number): string {
  const n = String(index).padStart(3, "0");
  if (index === 0) return `${FIRST_FILE} ${LATIN_TITLE}.en.srt`;
  if (index % 10 === 9) return `Serenity/Recordings/${n} ${LATIN_TITLE} ${CJK_TITLE}.mkv`;
  if (index % 4 === 1) return `Serenity/Season ${1 + (index % 3)}/${n} ${LATIN_TITLE}.en.srt`;
  if (index % 4 === 2) return `AnKor 教程/${n} ${CJK_TITLE}.zh.srt`;
  if (index % 4 === 3) return `${n} ${CJK_TITLE} ${LATIN_TITLE}.srt`;
  return `${n} Short.srt`;
}

const isoDaysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

function transcriptionHistory(media: string) {
  return Array.from({ length: 40 }, (_, i) => {
    const status = (["succeeded", "failed", "cancelled", "succeeded"] as const)[i % 4];
    const input = path.join(media, i % 2 ? `AnKor 教程/${i} ${CJK_TITLE}.mkv` : `Serenity/${i} ${LATIN_TITLE}.mkv`);
    return {
      id: `attempt-${i}`,
      inputPath: input,
      outputPath: input.replace(/\.mkv$/, ".srt"),
      model: i % 3 ? "large-v3-turbo" : "nemotron-3.5-asr",
      language: i % 5 ? "auto" : "zh",
      outputFormat: "srt",
      postAction: "none",
      status,
      startedAt: isoDaysAgo(i / 3),
      finishedAt: i % 7 === 0 ? null : isoDaysAgo(i / 3 - 0.01),
      durationSeconds: i % 6 === 0 ? null : 600 + i * 37,
      errorSummary: status === "failed" ? LONG_ERROR : null,
    };
  });
}

function logRows() {
  const levels = ["info", "warn", "error", "info", "debug"];
  const categories = ["translation", "youtube", "transcription", "system", "scanner"];
  return Array.from({ length: 200 }, (_, i) => ({
    timestamp: isoDaysAgo(i / 40),
    level: levels[i % levels.length],
    category: categories[i % categories.length],
    message:
      i % 3 === 0
        ? `Translated /media/Serenity/Season 1/${LATIN_TITLE}.en.srt to German in 41 batches`
        : i % 3 === 1
          ? `${LONG_ERROR} https://api.example.invalid/v1/chat/completions?model=browser-model&attempt=${i}`
          : `Scanned ${CJK_TITLE}`,
  }));
}

const USAGE_MODELS = [
  { connection: "browser", label: "Browser connection", provider: "local", model: "browser-model", price: 0 },
  {
    connection: "cloud",
    label: "Serenity Engineering cloud account",
    provider: "openai",
    model: "gpt-4.1-mini",
    price: 0.6,
  },
  {
    connection: "claude",
    label: "AnKor research workspace",
    provider: "anthropic",
    model: "claude-sonnet-4-5-20250929",
    price: 9,
  },
] as const;
const USAGE_KINDS = ["analysis", "chunk", "chunk", "chunk", "single", "refine", "title", "convert", "check"] as const;

/** A month of LLM calls, with quiet days, a peak day, priced and local models, and long file names. */
function usageRows(media: string) {
  return Array.from({ length: 240 }, (_, i) => {
    const day = i % 29;
    const model = USAGE_MODELS[i % USAGE_MODELS.length];
    const input = (day === 4 ? 40_000 : 1_200) + ((i * 7919) % 18_000);
    const output = Math.round(input * 0.4);
    const name = i % 2 ? `${LATIN_TITLE}.en.srt` : `${CJK_TITLE}.zh.srt`;
    return {
      ts: isoDaysAgo(day % 6 === 5 ? day + 0.5 : day),
      job_id: i % 5 ? i : null,
      src: path.join(media, i % 3 ? "Serenity" : "AnKor 教程", name),
      srt_name: name,
      kind: USAGE_KINDS[i % USAGE_KINDS.length],
      connection_id: model.connection,
      connection_label: model.label,
      provider: model.provider,
      model: model.model,
      input_tokens: input,
      output_tokens: output,
      cost_usd: model.price ? ((input + output) * model.price) / 1_000_000 : null,
    };
  });
}

function editConfig(app: AppFixture, edit: (config: { settings: Record<string, string> }) => void) {
  const file = path.join(app.directories.config, "config.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  edit(config);
  fs.writeFileSync(file, JSON.stringify(config));
}

async function follow(app: AppFixture, id: string, title: string, mode: "auto" | "manual", offset: number) {
  const entries = Array.from({ length: VIDEOS_PER_PLAYLIST }, (_, i) => ({
    id: `wm${String(offset + i).padStart(9, "0")}`,
    title: i % 2 ? `${CJK_TITLE} ${i}` : `${LATIN_TITLE} ${i}`,
    channel: i % 5 === 0 ? undefined : "Serenity Engineering Conference Recordings Channel",
    duration: 600 + i * 61,
    timestamp: Date.now() / 1000 - i * 86_400,
  }));
  app.youtubeListing({ id, title, availability: "public", playlist_count: entries.length, entries });
  const response = await fetch(`${app.url}/api/youtube/playlists`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: id, title, mode, backfill: { kind: "all" } }),
  });
  if (!response.ok) throw new Error(`Following ${title} failed.\n${await response.text()}`);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const { playlists } = (await (await fetch(`${app.url}/api/youtube/playlists`)).json()) as {
      playlists: { id: string; counts: { total: number } }[];
    };
    if ((playlists.find((p) => p.id === id)?.counts.total ?? 0) >= VIDEOS_PER_PLAYLIST) return;
    await delay(100);
  }
  throw new Error(`The listing of ${title} never arrived`);
}

/**
 * Seeds the scratch state with what real use looks like: 200 subtitles with
 * 80+ character Latin and CJK names, failed jobs with long errors, a
 * transcription history with missing durations, two followed playlists with
 * saved notes and unconfirmed upload dates, a month of LLM usage, and a long log.
 */
export async function seedRealisticState(app: AppFixture): Promise<void> {
  for (let index = 0; index < FILE_COUNT; index++) app.addSubtitle(fileName(index));
  const failed = await Promise.all([3, 7, 11].map((index) => app.enqueue(fileName(index))));
  await follow(app, PLAYLIST_IDS[0], FIRST_PLAYLIST_TITLE, "manual", 0);
  await follow(app, PLAYLIST_IDS[1], CJK_TITLE, "manual", VIDEOS_PER_PLAYLIST);

  await app.stop();
  const notesRoot = path.join(app.directories.media, "Notes");
  editConfig(app, (config) => {
    config.settings.transcription_enabled = "1";
    config.settings.transcription_backend_url = UNREACHABLE_BACKEND;
  });
  fs.writeFileSync(
    path.join(app.directories.data, "transcription-history.json"),
    JSON.stringify(transcriptionHistory(app.directories.media)),
  );
  fs.mkdirSync(notesRoot, { recursive: true });
  const database = new Database(path.join(app.directories.data, "subsmelt.db"));
  try {
    const addTask = database.prepare(
      `INSERT INTO tasks (id, source_lang, target_lang, output_pattern, lang_code, created_at)
       VALUES (?, 'Automatic', ?, ?, ?, ?)`,
    );
    addTask.run(2, "German", "{{name}}.de.srt", "de", isoDaysAgo(0));
    addTask.run(3, "Chinese (Traditional)", "{{name}}.zh-TW.srt", "zh-TW", isoDaysAgo(0));
    // A task the upgrade restored without its language: the Languages page marks it.
    database
      .prepare(
        `INSERT INTO tasks (id, source_lang, target_lang, output_pattern, lang_code, enabled, restored, created_at)
         VALUES (4, 'Automatic', 'Restored task 4 (qqq)', '{{name}}.{{lang_code}}.srt', 'qqq', 0, 1, ?)`,
      )
      .run(isoDaysAgo(0));
    const markFailed = database.prepare("UPDATE jobs SET status = 'error', error = ? WHERE id = ?");
    for (const id of failed) markFailed.run(LONG_ERROR, id);
    const videos = database.prepare("SELECT video_id, title FROM youtube_videos ORDER BY video_id").all() as {
      video_id: string;
      title: string;
    }[];
    const save = database.prepare("UPDATE youtube_videos SET status = 'done', note_path = ? WHERE video_id = ?");
    const fail = database.prepare("UPDATE youtube_videos SET status = 'failed', reason = ? WHERE video_id = ?");
    const dateUnknown = database.prepare(
      "UPDATE youtube_videos SET status = 'skipped', skip_kind = 'date_unknown' WHERE video_id = ? AND playlist_id = ?",
    );
    videos.forEach((video, i) => {
      if (i % 11 === 5 && i < 11 * UNCONFIRMED_DATES) dateUnknown.run(video.video_id, PLAYLIST_IDS[0]);
      else if (i % 3 === 0) {
        const note = path.join(notesRoot, `${video.video_id}.md`);
        fs.writeFileSync(note, `# ${video.title}\n\n${LONG_ERROR}\n\n- ${LATIN_TITLE}\n- ${CJK_TITLE}\n`);
        save.run(note, video.video_id);
      } else if (i % 7 === 0) fail.run(LONG_ERROR, video.video_id);
    });
    const insertLog = database.prepare(
      "INSERT INTO logs (timestamp, level, category, message) VALUES (@timestamp, @level, @category, @message)",
    );
    for (const row of logRows()) insertLog.run(row);
    const insertUsage = database.prepare(
      `INSERT INTO llm_usage (ts, job_id, src, srt_name, kind, connection_id, connection_label, provider, model,
        input_tokens, output_tokens, cost_usd)
       VALUES (@ts, @job_id, @src, @srt_name, @kind, @connection_id, @connection_label, @provider, @model,
        @input_tokens, @output_tokens, @cost_usd)`,
    );
    for (const row of usageRows(app.directories.media)) insertUsage.run(row);
  } finally {
    database.close();
  }
  await app.start();
}
