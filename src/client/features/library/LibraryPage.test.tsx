import test from "node:test";
import assert from "node:assert/strict";
import { renderPage, SeededError, type QuerySeed } from "../../test-render";
import type { Job, ScannedFile, Task } from "../../types";
import { makeJob, makeTask, makeTaskStatus } from "../../test-fixtures";
import { LibraryPage } from "./LibraryPage";

const noJobs = [["jobs"], { jobs: [], queueRunning: false, currentJobId: null }] as const;
const settings = [["settings"], { _media_dir: "/media" }] as const;
const library = (files: ScannedFile[]) => [["library"], { files, newJobs: 0, totalSubtitles: 0 }] as const;

const episode: ScannedFile = {
  videoPath: "/media/TV/Severance/Season 02/Severance.S02E08.Sweet.Vitriol.1080p.ATVP.WEB-DL.mkv",
  videoName: "Severance.S02E08.Sweet.Vitriol.1080p.ATVP.WEB-DL.mkv",
  videoMtime: 1,
  subtitles: [
    {
      srtPath: "/media/TV/Severance/Season 02/Severance.S02E08.Sweet.Vitriol.1080p.ATVP.WEB-DL.en.srt",
      srtName: "Severance.S02E08.Sweet.Vitriol.1080p.ATVP.WEB-DL.en.srt",
      tasks: [
        makeTaskStatus({ taskId: 1, targetLang: "Traditional Chinese", langCode: "chi", status: "new" }),
        makeTaskStatus({ taskId: 2, targetLang: "Japanese", langCode: "jpn", status: "skipped" }),
      ],
    },
  ],
};

const render = (seed: QuerySeed) => renderPage(<LibraryPage />, seed);

test("while the library loads, the header's Scan stays available and no empty state flashes", () => {
  const page = render([noJobs, settings]);
  assert.equal(page.headings[0], "Library");
  assert.ok(page.buttons.includes("Scan"));
  assert.ok(!page.text.includes("No media found yet"));
  assert.match(page.html, /aria-hidden="true"/);
});

test("a failed scan preview says what failed and offers a retry", () => {
  const page = render([noJobs, settings, [["library"], new SeededError("MEDIA_DIR is not readable")]]);
  assert.ok(page.text.includes("The library could not be loaded: MEDIA_DIR is not readable"));
  assert.ok(page.buttons.includes("Retry"));
  assert.ok(!page.text.includes("No media found yet"));
});

test("partial library results display directory errors", () => {
  const page = render([
    noJobs,
    settings,
    [
      ["library"],
      {
        files: [episode],
        newJobs: 0,
        totalSubtitles: 1,
        complete: false,
        errors: [{ path: "/media/private", message: "permission denied" }],
      },
    ],
  ]);
  assert.ok(page.text.includes("Scan incomplete"));
  assert.ok(page.text.includes("/media/private"));
  assert.ok(page.text.includes("permission denied"));
});

test("an incomplete empty preview does not claim the library is empty", () => {
  const page = render([
    noJobs,
    settings,
    [["library"], { files: [], newJobs: 0, totalSubtitles: 0, complete: false, errors: [] }],
  ]);
  assert.ok(page.text.includes("Scan incomplete"));
  assert.ok(!page.text.includes("No media found yet"));
});

test("an empty library explains itself and points at media sources", () => {
  const page = render([noJobs, settings, library([])]);
  assert.ok(page.headings.includes("No media found yet"));
  assert.ok(page.links.includes("Set up media sources"));
  assert.ok(!page.buttons.some((label) => label.startsWith("All")), "no status chips without media");
});

test("a file with an untranslated language is a Not queued row with a Translate button", () => {
  const page = render([noJobs, settings, library([episode])]);
  assert.ok(page.text.includes("1 file"));
  assert.ok(page.buttons.includes("All 1"));
  assert.ok(page.buttons.includes("Not queued 1"));
  assert.ok(!page.buttons.some((label) => label.startsWith("Needs transcription")), "no empty file filter");
  assert.ok(
    page.text.includes("Severance.S02E08.Sweet.Vitriol.1080p.ATVP.WEB-DL.en.srt Traditional Chinese · chi Not queued"),
  );
  assert.ok(page.buttons.includes("Translate"));
  assert.ok(!page.text.includes("Japanese · jpn"), "a skipped language has nothing left to do");
  assert.equal(page.buttons.filter((label) => label === "Scan").length, 1);
  assert.ok(page.links.includes("Upload file"));
});

test("a video with no subtitles is a No subtitles row; Transcribe appears once transcription is on", () => {
  const bare: ScannedFile = {
    videoPath: "/media/Movies/Perfect.Days.mkv",
    videoName: "Perfect.Days.mkv",
    videoMtime: 1,
    subtitles: [],
  };
  const off = render([noJobs, settings, library([bare])]);
  assert.ok(off.text.includes("Perfect.Days.mkv No subtitles"));
  assert.ok(off.buttons.includes("Needs transcription 1"));
  assert.ok(!off.buttons.includes("Transcribe"));

  const on = render([noJobs, [["settings"], { _media_dir: "/media", transcription_enabled: "1" }], library([bare])]);
  assert.ok(on.buttons.includes("Transcribe"));
});

function job(id: number, name: string, status: string): Job {
  return makeJob({
    id,
    srt_path: `/media/Show/${name}`,
    output_path: `/media/Show/${name.replace(".en.srt", ".zh-TW.srt")}`,
    status,
    total_cues: 100,
    completed_cues: status === "done" ? 100 : 0,
    error: status === "error" ? "boom" : null,
    target_lang: "Traditional Chinese",
    lang_code: "zh-TW",
  });
}

const zhTask: Task = makeTask({
  id: 1,
  source_lang: "English",
  target_lang: "Traditional Chinese",
  output_pattern: "",
  lang_code: "zh-TW",
});

const configured: QuerySeed = [
  [
    ["jobs"],
    {
      jobs: [
        job(1, "Episode 01.en.srt", "done"),
        job(2, "Episode 02.en.srt", "error"),
        job(3, "Episode 03.en.srt", "pending"),
      ],
      queueRunning: false,
      currentJobId: null,
    },
  ],
  [["tasks"], [zhTask]],
  [["settings"], { _llm_configured: true, _media_dir: "/media" }],
  library([episode]),
];

const selectedTab = (page: { html: string }) =>
  page.html
    .match(/aria-pressed="true"[^>]*>(.*?)<\/button>/)?.[1]
    .replace(/<[^>]+>/g, " ")
    .trim();

test("the home page opens on the Queue while a job waits, its status chips ordered by what needs someone", () => {
  const page = renderPage(<LibraryPage />, configured);
  assert.equal(selectedTab(page), "Jobs 4");
  assert.ok(page.buttons.includes("Files"), "Files is a row layout of the Jobs view");
  assert.ok(!page.buttons.includes("Transcriptions"), "no Transcriptions view while transcription is off");
  assert.match(page.html, /aria-pressed="true"[^>]*>Queue/);
  assert.ok(page.text.includes("Episode 03.en.srt"), "the waiting job is in view");
  assert.ok(!page.text.includes("Episode 02.en.srt"), "a failed job is not in the Queue");
  const chips = ["Queue 1", "Errors 1", "Not queued 1", "Done 1", "All 4"].map((label) => page.buttons.indexOf(label));
  assert.ok(
    chips.every((at, i) => at >= 0 && (i === 0 || at > chips[i - 1])),
    `chip order ${page.buttons.join(" | ")}`,
  );
});

test("All, once chosen, lists the library's unqueued files among the jobs", () => {
  const page = renderPage(<LibraryPage />, configured, { path: "/?status=all" });
  assert.match(page.html, /aria-pressed="true"[^>]*>All/);
  assert.ok(page.text.includes("Severance.S02E08.Sweet.Vitriol.1080p.ATVP.WEB-DL.en.srt"));
  assert.ok(page.text.includes("Episode 02.en.srt"));
});

test("a fresh install shows the setup checklist, and its Jobs view says the queue is empty", () => {
  const fresh: QuerySeed = [noJobs, [["tasks"], []], [["settings"], {}]];
  const files = renderPage(<LibraryPage />, fresh);
  assert.ok(files.text.includes("Setup checklist 0 of 4 done Dismiss"));
  assert.ok(files.text.includes("LLM connection Configure endpoint and model."));
  assert.ok(files.text.includes("Translation targets Add at least one enabled translation target."));
  assert.ok(files.text.includes("Media discovered Run scan to discover subtitle files. Scan now"));

  const jobs = renderPage(<LibraryPage />, fresh, { path: "/?view=jobs" });
  assert.ok(jobs.text.includes("Nothing here yet"));
  assert.ok(jobs.buttons.includes("All 0"));
});

test("?status=all lists every seeded job with its status filters and bulk actions", () => {
  const page = renderPage(<LibraryPage />, configured, { path: "/?view=jobs&status=all" });
  assert.equal(selectedTab(page), "Jobs 4");
  assert.ok(page.text.includes("Episode 01.en.srt Traditional Chinese · zh-TW Done 100/100 cues"));
  assert.ok(page.text.includes("Episode 02.en.srt Traditional Chinese · zh-TW Error"));
  assert.ok(page.text.includes("Episode 03.en.srt Traditional Chinese · zh-TW #1 Place 1 in the queue Pending"));
  assert.ok(!page.text.includes("Nothing here yet"));
  for (const label of [
    "All 4",
    "Not queued 1",
    "Queue 1",
    "Done 1",
    "Errors 1",
    "Retry visible errors (1)",
    "Clear finished",
  ]) {
    assert.ok(page.buttons.includes(label), `missing button ${label}`);
  }
  assert.ok(!page.text.includes("Tokens"), "token usage lives in Settings > Usage");
});

const queued = (id: number, name: string, partial: Partial<Job>) => ({ ...job(id, name, "pending"), ...partial });

const queueSeed: QuerySeed = [
  [
    ["jobs"],
    {
      jobs: [
        queued(1, "Anchor.en.srt", { created_at: "2026-12-01 09:00:00" }),
        queued(2, "Zebra.en.srt", { created_at: "2026-12-01 10:00:00" }),
        queued(3, "Batch.en.srt", { created_at: "2026-12-01 08:00:00", batch_id: 7, priority: -1 }),
        queued(4, "Held.en.srt", { created_at: "2026-12-01 07:00:00", batch_id: 8, priority: -1 }),
        queued(5, "Moved.en.srt", { created_at: "2026-12-01 11:00:00", priority: 2 }),
        { ...job(6, "Running.en.srt", "translating"), started_at: "2026-12-01 12:00:00" },
        job(7, "Finished.en.srt", "done"),
      ],
      queueRunning: true,
      currentJobId: 6,
      batches: [
        { id: 7, folder: "Serenity", state: "running", total: 1, settled: 0, translating: 0, failed: 0 },
        { id: 8, folder: "Anchor", state: "paused", total: 1, settled: 0, translating: 0, failed: 0 },
      ],
    },
  ],
  [["tasks"], [zhTask]],
  [["settings"], { _llm_configured: true, _media_dir: "/media" }],
  library([]),
];

test("the Queue lists translating jobs, then waiting jobs in the order they run, then a paused batch", () => {
  const page = renderPage(<LibraryPage />, queueSeed, { path: "/?status=queue" });
  assert.match(page.html, /aria-pressed="true"[^>]*>Queue/);
  assert.ok(page.buttons.includes("Queue 6"), "translating and pending jobs, a paused batch's included");
  assert.ok(!page.buttons.some((label) => /^(Pending|Translating) \d/.test(label)), "one chip, not two");
  const rows = [...page.text.matchAll(/(\S+)\.en\.srt Traditional/g)].map((match) => match[1]);
  assert.deepEqual(rows, ["Running", "Moved", "Anchor", "Zebra", "Batch", "Held"]);
  assert.ok(!page.text.includes("Finished"));
  assert.ok(page.text.includes("Moved.en.srt Traditional Chinese · zh-TW #1 Place 1 in the queue Pending Next"));
  assert.ok(page.text.includes("Zebra.en.srt Traditional Chinese · zh-TW #3 Place 3 in the queue Pending Run next"));
  assert.ok(page.text.includes("Batch.en.srt Traditional Chinese · zh-TW #4 Place 4 in the queue Waiting · batch"));
  assert.ok(page.text.includes("Held.en.srt Traditional Chinese · zh-TW Paused · batch"));
});

test("old Pending and Translating links open the Queue", () => {
  for (const status of ["pending", "translating"]) {
    const page = renderPage(<LibraryPage />, queueSeed, { path: `/?status=${status}` });
    assert.match(page.html, /aria-pressed="true"[^>]*>Queue/, status);
    assert.ok(page.text.includes("Held.en.srt"), status);
  }
});

test("an empty Queue says what it is for", () => {
  const page = renderPage(
    <LibraryPage />,
    configured.map((entry) => (entry[0][0] === "jobs" ? noJobs : entry)),
    {
      path: "/?status=queue",
    },
  );
  assert.ok(page.text.includes("Nothing is waiting or translating"));
  assert.ok(page.buttons.includes("Queue 0"));
});

test("an empty status says what that status holds, on desktop and on phones", () => {
  const unqueued: QuerySeed = [noJobs, [["tasks"], [zhTask]], settings, library([episode])];
  const expected: Record<string, string> = {
    error: "No failed translations",
    done: "Nothing translated yet",
    queue: "Nothing is waiting or translating",
    needsTranscription: "Every video has a subtitle",
    skipped: "No skipped translations",
  };
  for (const isMobile of [false, true]) {
    for (const [status, text] of Object.entries(expected)) {
      const page = renderPage(<LibraryPage />, unqueued, { path: `/?status=${status}`, isMobile });
      assert.ok(page.text.includes(text), `${status}: ${text}`);
      assert.ok(!page.text.includes("No jobs match"), `${status} has no filter to blame`);
      assert.ok(!page.text.includes("sticky actions"), "no hint about actions that no longer exist");
    }
  }
});

test("?view=jobs&status=error shows only the failed job", () => {
  const page = renderPage(<LibraryPage />, configured, { path: "/?view=jobs&status=error" });
  assert.ok(page.text.includes("Episode 02.en.srt"));
  assert.ok(!page.text.includes("Episode 01.en.srt"));
  assert.ok(!page.text.includes("Episode 03.en.srt"));
  assert.match(page.html, /aria-pressed="true"[^>]*>Errors/);
});

test("a link to Skipped keeps its chip, selected, while no job is skipped", () => {
  const page = renderPage(<LibraryPage />, configured, { path: "/?status=skipped" });
  assert.match(page.html, /aria-pressed="true"[^>]*>Skipped/);
  assert.ok(page.buttons.includes("Skipped 0"));
  assert.ok(!renderPage(<LibraryPage />, configured).buttons.some((label) => label.startsWith("Skipped")));
});

test("a link to a status or a folder leaves the Filters panel closed", () => {
  const filtersPanel = (html: string) => html.match(/aria-expanded="(\w+)"[^>]*><span>Filters<\/span>/)?.[1];
  for (const isMobile of [false, true]) {
    for (const path of ["/?status=error", "/?folder=Show", "/?status=done&folder=Show"]) {
      const page = renderPage(<LibraryPage />, configured, { path, isMobile });
      assert.equal(filtersPanel(page.html), "false", `${path} on ${isMobile ? "a phone" : "desktop"}`);
      assert.ok(!page.text.includes("All translations"), `${path}: the panel's controls are not rendered`);
    }
  }
});

test("the queue band offers Run all while jobs wait, and is absent when nothing is queued", () => {
  const waiting = renderPage(<LibraryPage />, configured);
  assert.ok(waiting.text.includes("Queue idle 1 more in queue ▶ Run All"));

  const translating = { ...job(4, "Episode 04.en.srt", "translating"), completed_cues: 40 };
  const running = renderPage(<LibraryPage />, [
    [
      ["jobs"],
      {
        jobs: [translating, job(5, "Episode 05.en.srt", "translating"), job(3, "Episode 03.en.srt", "pending")],
        queueRunning: true,
        currentJobId: 4,
      },
    ],
    settings,
    library([episode]),
  ]);
  assert.ok(running.text.includes("Queue running 1 more in queue ⏹ Stop Episode 04.en.srt → zh-TW 40%"));
  assert.ok(running.text.includes("Episode 05.en.srt → zh-TW"), "every translating job has its own line");
  assert.ok(waiting.buttons.includes("▶ Run All"));

  const idle = renderPage(<LibraryPage />, [noJobs, settings, library([episode])]);
  assert.ok(!idle.text.includes("Queue idle"));
  assert.ok(!idle.buttons.includes("▶ Run All"));
});

test("the queue band offers Stop while a run waits for the shared GPU", () => {
  const page = renderPage(<LibraryPage />, [
    ...configured,
    [
      ["queue-status"],
      {
        running: false,
        waitingForGpu: true,
        currentJobId: null,
        currentJob: null,
        activeConnections: [],
        pendingCount: 1,
        watcherRunning: false,
      },
    ],
  ]);
  assert.ok(page.text.includes("Waiting for the GPU 1 more in queue ⏹ Stop"));
  assert.ok(page.buttons.includes("⏹ Stop"));
  assert.ok(!page.buttons.includes("▶ Run All"));
});

test("the Jobs view shows a loading skeleton, not the empty hint, before the first jobs response", () => {
  const seed: QuerySeed = [
    [["tasks"], [zhTask]],
    [["settings"], { _llm_configured: true }],
  ];
  for (const isMobile of [false, true]) {
    const page = renderPage(<LibraryPage />, seed, { isMobile, path: "/?view=jobs" });
    assert.ok(page.text.includes("Loading…"));
    assert.ok(!page.text.includes("Nothing here yet"));
    assert.match(page.html, /aria-busy="true"/);
  }
});

test("a failed jobs request in the Jobs view says what failed with a retry, not the empty hint", () => {
  const page = renderPage(
    <LibraryPage />,
    [
      [["jobs"], new SeededError("database is locked")],
      [["tasks"], [zhTask]],
      [["settings"], { _llm_configured: true }],
    ],
    { path: "/?view=jobs" },
  );
  assert.ok(page.text.includes("Could not load the job queue: database is locked"));
  assert.ok(page.buttons.includes("Retry"));
  assert.ok(!page.text.includes("Nothing here yet"));
  assert.ok(!page.text.includes("Loading…"));
});

test("the phone header carries the LLM status beside Scan", () => {
  const llmStatus = {
    mode: "fallback",
    connections: [
      { id: "desk", label: "Desk GPU", model: "qwen", host: "10.0.0.5:1234", state: "in_use", jobIds: [4] },
      { id: "spare", label: "Spare box", model: "gemma", host: "10.0.0.6:1234", state: "offline", jobIds: [] },
    ],
  };
  const page = renderPage(<LibraryPage />, [...configured, [["llm-status"], llmStatus]], { isMobile: true });
  assert.equal(page.buttons[0], "Translating on Desk GPU 1 offline");
  assert.ok(page.buttons.includes("Scan"));
  assert.ok(page.buttons.includes("▶ Run All"));
});

test("the setup checklist lists only the steps left, with progress beside its title", () => {
  const page = renderPage(<LibraryPage />, [
    ...configured,
    [["jobs"], { jobs: [job(3, "Episode 03.en.srt", "pending")], queueRunning: false, currentJobId: null }],
  ]);
  assert.ok(page.text.includes("Setup checklist 3 of 4 done Dismiss Queue status Queue is idle. Run queue"));
  for (const finished of ["LLM connection", "Translation targets", "Media discovered"]) {
    assert.ok(!page.text.includes(finished), `${finished} is done and hidden`);
  }
});

test("?rows=files lists one row per file with a chip per language, and filters count files", () => {
  const page = renderPage(<LibraryPage />, configured, { path: "/?rows=files&status=all" });
  assert.match(page.html, /aria-pressed="true"[^>]*>Files/);
  assert.ok(page.text.includes("Severance.S02E08.Sweet.Vitriol.1080p.ATVP.WEB-DL.mkv TV/Severance/Season 02"));
  assert.match(page.html, /<\/svg>chi/);
  assert.match(page.html, /<\/svg>jpn/);
  assert.ok(page.buttons.includes("All 1"), "one file, not four rows");
  assert.ok(page.buttons.includes("Not queued 1"));
  assert.ok(!page.text.includes("Episode 01.en.srt"), "jobs with no Library file are not files");
});

test("Files exposes an accessible sort selector on desktop and mobile, not Jobs", () => {
  for (const isMobile of [false, true]) {
    const files = renderPage(<LibraryPage />, configured, { path: "/?rows=files", isMobile });
    assert.match(files.html, /<label for="library-file-sort"[^>]*>Sort files<\/label>/);
    for (const label of ["Name: A–Z", "Name: Z–A", "Date modified: newest first", "Date modified: oldest first"]) {
      assert.ok(files.html.includes(label), label);
    }
    const jobs = renderPage(<LibraryPage />, configured, { path: "/?rows=jobs", isMobile });
    assert.ok(!jobs.html.includes('id="library-file-sort"'));
  }
});

test("Files remain visible when the jobs query fails, without fabricated statuses or actions", () => {
  for (const isMobile of [false, true]) {
    const page = renderPage(<LibraryPage />, [settings, library([episode]), [["jobs"], new SeededError("offline")]], {
      path: "/?rows=files&status=error",
      isMobile,
    });
    assert.ok(page.text.includes(episode.videoName!));
    assert.ok(page.text.includes("Could not load the job queue: offline"));
    assert.ok(page.text.includes("Job statuses and file details are unavailable"));
    assert.ok(page.buttons.includes("Retry"));
    assert.ok(!page.text.includes("Traditional Chinese"));
    assert.ok(!page.buttons.some((button) => button.startsWith("Not queued")));
    assert.match(page.html, /disabled=""[^>]*title=/);
  }
});

test("Files applies the URL sort on desktop and mobile", () => {
  const second = { ...episode, videoPath: "/media/Alpha.mkv", videoName: "Alpha.mkv" };
  for (const isMobile of [false, true]) {
    const page = renderPage(<LibraryPage />, [settings, noJobs, library([second, episode])], {
      path: "/?rows=files&sort=name-desc",
      isMobile,
    });
    assert.ok(page.html.indexOf(episode.videoName!) < page.html.indexOf("Alpha.mkv"));
    assert.match(page.html, /value="name-desc" selected=""/);
  }
});

test("completed jobs hide the first-run checklist on the initial render", () => {
  const page = render([
    settings,
    library([episode]),
    [["tasks"], [zhTask]],
    [["jobs"], { jobs: [job(1, "Episode 01.en.srt", "done")], queueRunning: false, currentJobId: null }],
  ]);

  assert.doesNotMatch(page.html, /aria-label="Setup checklist"/);
});

test("a file awaiting source review has a review label in the Files list", () => {
  const page = renderPage(
    <LibraryPage />,
    [
      settings,
      noJobs,
      library([episode]),
      [
        ["transcription-work"],
        { items: [{ id: "review", kind: "file", input: episode.videoPath, status: "needs_review" }] },
      ],
    ],
    { path: "/?rows=files", isMobile: true },
  );

  assert.ok(page.buttons.some((label) => label.includes(episode.videoName!) && label.includes("Needs review")));
});

test("a folder named all shows finished jobs in that subtree only", () => {
  const jobs = [
    { ...job(1, "Root.en.srt", "done"), srt_path: "/media/all/Root.en.srt" },
    { ...job(2, "Child.en.srt", "done"), srt_path: "/media/all/nested/Child.en.srt" },
    job(3, "Sibling.en.srt", "done"),
  ];
  const seed: QuerySeed = [...configured, [["jobs"], { jobs, queueRunning: false, currentJobId: null }]];
  const global = renderPage(<LibraryPage />, seed, { path: "/?folder=all" });
  assert.match(global.text, /Sibling\.en\.srt/);

  const scoped = renderPage(<LibraryPage />, seed, { path: "/?folder=all&folderScope=path" });
  assert.match(scoped.text, /Root\.en\.srt/);
  assert.match(scoped.text, /Child\.en\.srt/);
  assert.doesNotMatch(scoped.text, /Sibling\.en\.srt/);
  assert.ok(scoped.buttons.includes("Clear finished"));
  assert.ok(scoped.buttons.includes("Done 2"));
});
