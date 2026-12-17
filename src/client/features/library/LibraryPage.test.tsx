import test from "node:test";
import assert from "node:assert/strict";
import { renderPage, SeededError, type QuerySeed } from "../../test-render";
import type { Job, QueueStatus, ScannedFile, Task } from "../../types";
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
        makeTaskStatus({ taskId: 2, targetLang: "Japanese", langCode: "jpn", status: "skipped", outputExists: true }),
      ],
    },
  ],
};
const bare: ScannedFile = {
  videoPath: "/media/Movies/Perfect.Days.mkv",
  videoName: "Perfect.Days.mkv",
  videoMtime: 1,
  subtitles: [],
};

const render = (seed: QuerySeed, path = "/", isMobile = false) => renderPage(<LibraryPage />, seed, { path, isMobile });

/** The status chips as "Label count", in the order shown, and the one chosen. */
const chips = (page: { html: string }) => {
  const group = page.html.match(/aria-label="Filter by status"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? "";
  const all = Array.from(group.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g), ([, attrs, inner]) => ({
    label: inner
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
    pressed: attrs.includes('aria-pressed="true"'),
  }));
  return { labels: all.map((chip) => chip.label), chosen: all.find((chip) => chip.pressed)?.label };
};

test("while the library loads, the header's Scan stays available and no empty state flashes", () => {
  const page = render([noJobs, settings]);
  assert.equal(page.headings[0], "Library");
  assert.ok(page.buttons.includes("Scan"));
  assert.ok(!page.text.includes("No media found yet"));
  assert.match(page.html, /aria-busy="true"/);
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
  assert.deepEqual(chips(page).labels, [], "no status chips without media");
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

// Three jobs on subtitles the scan has not listed, and one Library file nobody queued.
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

test("every file is one row, and the header, the All chip and the state chips count the same files", () => {
  const page = render(configured, "/?status=all");
  assert.ok(page.text.includes("Library 4 files"));
  assert.deepEqual(chips(page), {
    labels: ["All 4", "Needs attention 1", "Failed 1", "In queue 1", "Not translated 1", "Done 1"],
    chosen: "All 4",
  });
  for (const name of ["Episode 01.en.srt", "Episode 02.en.srt", "Episode 03.en.srt", episode.videoName!]) {
    assert.ok(page.text.includes(name), name);
  }
  assert.ok(page.text.includes(`${episode.videoName} TV/Severance/Season 02`), "a row names its folder");
  assert.match(page.html, /<\/svg>chi<\/span>/, "a chip per language");
  assert.match(page.html, /<\/svg>jpn<\/span>/);
  for (const gone of ["Jobs", "Files", "Transcriptions"]) assert.ok(!page.buttons.includes(gone), `no ${gone} switch`);
});

test("a language filter lists files by that language's state, and the chips count those files", () => {
  const chinese = render(configured, "/?status=all&lang=zh-TW");
  assert.deepEqual(chips(chinese), {
    labels: ["All 3", "Needs attention 1", "Failed 1", "In queue 1", "Done 1"],
    chosen: "All 3",
  });
  for (const name of ["Episode 01.en.srt", "Episode 02.en.srt", "Episode 03.en.srt"]) {
    assert.ok(chinese.text.includes(name), name);
  }
  assert.ok(!chinese.text.includes(episode.videoName!), "a file without the language is left out");
  assert.ok(chinese.text.includes("Library 4 files"), "the library total does not follow the filters");

  const failedJapanese = render(configured, "/?status=error&lang=jpn");
  assert.deepEqual(chips(failedJapanese), { labels: ["All 1", "Failed 0", "Done 1"], chosen: "Failed 0" });
  assert.ok(failedJapanese.text.includes("No failed translations"));

  const doneJapanese = render(configured, "/?status=done&lang=jpn");
  assert.ok(doneJapanese.text.includes(episode.videoName!), "Japanese is done though Chinese is not");
  assert.match(doneJapanese.html, /<\/svg>jpn<\/span>/);
  assert.doesNotMatch(doneJapanese.html, /<\/svg>chi<\/span>/, "the row shows the chosen language only");
});

test("the language filter combines with the folder chosen", () => {
  const inShow = render(configured, "/?folder=Show&status=all&lang=jpn");
  assert.deepEqual(chips(inShow), { labels: ["All 0"], chosen: "All 0" });
  assert.ok(!inShow.text.includes(episode.videoName!));
  const inTv = render(configured, "/?folder=TV&status=done&lang=jpn");
  assert.equal(chips(inTv).chosen, "Done 1");
  assert.ok(inTv.text.includes(episode.videoName!));
});

test("with a language chosen, Failed retries that language's failures only", () => {
  const both: ScannedFile = {
    videoPath: null,
    videoName: null,
    videoMtime: null,
    subtitles: [
      {
        srtPath: "/media/Show/Both.en.srt",
        srtName: "Both.en.srt",
        tasks: [
          makeTaskStatus({ taskId: 1, targetLang: "Traditional Chinese", langCode: "chi", status: "error", jobId: 7 }),
          makeTaskStatus({ taskId: 2, targetLang: "Japanese", langCode: "jpn", status: "error", jobId: 8 }),
        ],
      },
    ],
  };
  const failures = [
    makeJob({ id: 7, task_id: 1, status: "error", srt_path: "/media/Show/Both.en.srt", lang_code: "chi" }),
    makeJob({ id: 8, task_id: 2, status: "error", srt_path: "/media/Show/Both.en.srt", lang_code: "jpn" }),
  ];
  const seed: QuerySeed = [
    [["jobs"], { jobs: failures, queueRunning: false, currentJobId: null }],
    settings,
    library([both]),
  ];
  assert.ok(render(seed, "/?status=error").text.includes("2 translations failed Retry all 2"));
  const japanese = render(seed, "/?status=error&lang=jpn").text;
  assert.ok(japanese.includes("1 translation failed Retry"), "only the Japanese failure is retried");
});

test("the language control lists the folder's languages and shows the one chosen", () => {
  const page = render(configured, "/?status=all&lang=jpn");
  assert.match(page.html, /<label for="library-language"[^>]*>Language<\/label>/);
  for (const option of [
    "All languages",
    "Traditional Chinese (chi)",
    "Japanese (jpn)",
    "Traditional Chinese (zh-TW)",
  ]) {
    assert.ok(page.html.includes(`>${option}</option>`), option);
  }
  assert.match(page.html, /value="jpn" selected=""/);
  assert.doesNotMatch(
    render(configured, "/?folder=Show&status=all").html,
    /id="library-language"/,
    "a folder with one language has nothing to filter by",
  );
});

test("the page opens on In queue while a file waits, and lists only that file", () => {
  const page = render(configured);
  assert.equal(chips(page).chosen, "In queue 1");
  assert.ok(page.text.includes("Episode 03.en.srt"));
  for (const other of ["Episode 01.en.srt", "Episode 02.en.srt", episode.videoName!]) {
    assert.ok(!page.text.includes(other), other);
  }
});

test("Failed lists the failed file with one button to retry every failure shown", () => {
  const page = render(configured, "/?status=error");
  assert.equal(chips(page).chosen, "Failed 1");
  assert.ok(page.text.includes("Episode 02.en.srt"));
  assert.ok(!page.text.includes("Episode 01.en.srt"));
  assert.ok(page.text.includes("1 translation failed Retry"));
});

test("a file with one language done and one waiting is Not translated, not Done", () => {
  const page = render([...configured.slice(0, 3), library([episode])], "/?status=done");
  assert.ok(!page.text.includes(episode.videoName!));
  assert.ok(page.text.includes("Episode 01.en.srt"));
});

test("an empty status says what that status holds, on desktop and on phones", () => {
  const unqueued: QuerySeed = [noJobs, [["tasks"], [zhTask]], settings, library([episode])];
  const expected: Record<string, string> = {
    error: "No failed translations",
    done: "Nothing translated yet",
    queue: "Nothing is waiting or translating",
    needsTranscription: "Every video has a subtitle",
    manual: "No files wait for you to start them",
  };
  for (const isMobile of [false, true]) {
    for (const [status, text] of Object.entries(expected)) {
      const page = render(unqueued, `/?status=${status}`, isMobile);
      assert.ok(page.text.includes(text), `${status}: ${text}`);
      assert.equal(chips(page).chosen?.endsWith(" 0"), true, `${status} keeps its chip while it is chosen`);
    }
  }
});

test("links to old statuses open the status that shows the same files", () => {
  assert.equal(chips(render(configured, "/?status=pending")).chosen, "In queue 1");
  assert.equal(chips(render(configured, "/?status=skipped")).chosen, "Done 1");
  assert.equal(chips(render(configured, "/?view=jobs&rows=files&status=error")).chosen, "Failed 1");
});

test("a video with no subtitles says so on its row and counts under Needs transcription", () => {
  const page = render([noJobs, settings, library([bare])], "/?status=all");
  assert.ok(page.text.includes("Perfect.Days.mkv Movies No subtitles"));
  assert.ok(chips(page).labels.includes("Needs transcription 1"));
});

test("Needs attention combines failures with blocked sources and offers retry for the failed jobs only", () => {
  const page = render(
    [...configured, library([episode, { ...bare, intake: { action: "language_mismatch", language: "ja" } }])],
    "/?status=attention",
  );
  assert.equal(chips(page).chosen, "Needs attention 2");
  assert.ok(page.text.includes("Captions are in another language"));
  assert.ok(page.text.includes("Episode 02.en.srt"));
  assert.ok(page.text.includes("1 translation failed"));
  assert.ok(page.buttons.includes("Retry"));
  assert.ok(!page.text.includes(episode.videoName!), "a file ready to translate is not blocked");
});

test("a video's transcription shows on its row while it runs", () => {
  const work = (status: string, progress: number | null) =>
    [["transcription-work"], { items: [{ id: "w1", kind: "file", input: bare.videoPath, status, progress }] }] as const;
  const running = render([noJobs, settings, library([bare]), work("running", 45)], "/?status=all");
  assert.ok(running.text.includes("Perfect.Days.mkv Movies Transcribing 45%"));
});

/** The buttons on a file's row after the row itself: its own actions. */
const rowActions = (page: { html: string }, name: string) => {
  const row = page.html.split("<li").find((part) => part.includes(`>${name}</span>`)) ?? "";
  return Array.from(row.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g), ([, inner]) =>
    inner
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  ).slice(1);
};

test("a row offers Translate while one of its languages waits to be queued, and nothing once all are under way", () => {
  const page = render(configured, "/?status=all");
  assert.deepEqual(rowActions(page, episode.videoName!), ["Translate"]);
  for (const name of ["Episode 02.en.srt", "Episode 03.en.srt"]) {
    assert.deepEqual(rowActions(page, name), [], `${name} has no language left to queue`);
  }
  assert.match(page.html, /aria-label="Translate: Severance\.S02E08[^"]*\.mkv"/, "the button names its file");
  assert.deepEqual(rowActions(render(configured, "/?status=all&lang=jpn"), episode.videoName!), [], "Japanese is done");
  assert.deepEqual(rowActions(render(configured, "/?status=all&lang=chi"), episode.videoName!), ["Translate"]);
});

test("a row with a finished translation previews it in one click; a skipped language offers no preview", () => {
  const page = render(configured, "/?status=all");
  assert.deepEqual(rowActions(page, "Episode 01.en.srt"), [""], "an icon, named by its label");
  assert.match(page.html, /aria-label="Preview: Episode 01\.en\.srt"/, "the button names its file");
  assert.deepEqual(
    rowActions(render(configured, "/?status=all&lang=jpn"), episode.videoName!),
    [],
    "Japanese was skipped",
  );
});

test("a row whose translation is under way can be previewed to peek at its progress; a queued one cannot", () => {
  const running: ScannedFile = {
    videoPath: null,
    videoName: null,
    videoMtime: 0,
    subtitles: [
      {
        srtPath: "/media/Show/Running.en.srt",
        srtName: "Running.en.srt",
        tasks: [
          makeTaskStatus({
            taskId: 1,
            targetLang: "Traditional Chinese",
            langCode: "zh-TW",
            status: "pending",
            jobId: 31,
          }),
          makeTaskStatus({ taskId: 2, targetLang: "Japanese", langCode: "ja", status: "pending", jobId: 32 }),
        ],
      },
    ],
  };
  const jobs = [
    job(31, "Running.en.srt", "translating"),
    { ...job(32, "Running.en.srt", "pending"), task_id: 2, lang_code: "ja" },
  ];
  const page = render(
    [[["jobs"], { jobs, queueRunning: true, currentJobId: 31 }], settings, library([running])],
    "/?status=all",
  );
  assert.deepEqual(rowActions(page, "Running.en.srt"), [""], "one eye, for the language being translated");
  assert.match(page.html, /aria-label="Preview: Running\.en\.srt"/);
});

test("a row with several finished translations has one preview per language, each naming its language", () => {
  const twice: ScannedFile = {
    videoPath: null,
    videoName: null,
    videoMtime: 0,
    subtitles: [
      {
        srtPath: "/media/Show/Twice.en.srt",
        srtName: "Twice.en.srt",
        tasks: [
          makeTaskStatus({
            taskId: 1,
            targetLang: "Traditional Chinese",
            langCode: "zh-TW",
            status: "done",
            jobId: 21,
          }),
          makeTaskStatus({ taskId: 2, targetLang: "Japanese", langCode: "ja", status: "done", jobId: 22 }),
        ],
      },
    ],
  };
  const jobs = [job(21, "Twice.en.srt", "done"), { ...job(22, "Twice.en.srt", "done"), task_id: 2, lang_code: "ja" }];
  const page = render(
    [[["jobs"], { jobs, queueRunning: false, currentJobId: null }], settings, library([twice])],
    "/?status=all",
  );
  assert.deepEqual(rowActions(page, "Twice.en.srt"), ["zh-TW", "ja"]);
  assert.match(page.html, /aria-label="Preview ja: Twice\.en\.srt"/);
});

test("a video with no subtitles offers Transcribe + Translate while transcription is on and nothing runs for it", () => {
  const sttOn = [["settings"], { _media_dir: "/media", transcription_enabled: "1" }] as const;
  const work = (status: string) =>
    [
      ["transcription-work"],
      { items: [{ id: "w1", kind: "file", input: bare.videoPath, status, progress: null }] },
    ] as const;
  const name = bare.videoName!;
  assert.deepEqual(rowActions(render([noJobs, sttOn, library([bare])], "/?status=all"), name), [
    "Transcribe + Translate",
  ]);
  assert.deepEqual(rowActions(render([noJobs, settings, library([bare])], "/?status=all"), name), [], "STT is off");
  for (const status of ["queued", "running"]) {
    assert.deepEqual(
      rowActions(render([noJobs, sttOn, library([bare]), work(status)], "/?status=all"), name),
      [],
      `${status}: nothing to start`,
    );
  }
  assert.deepEqual(
    rowActions(render([noJobs, sttOn, library([bare]), work("failed")], "/?status=all"), name),
    ["Transcribe + Translate"],
    "a failed transcription can start again",
  );
});

test("a translating language shows how far it has got on the file's row", () => {
  const translating = { ...job(4, "Episode 04.en.srt", "translating"), completed_cues: 40 };
  const page = render(
    [[["jobs"], { jobs: [translating], queueRunning: true, currentJobId: 4 }], settings, library([])],
    "/?status=queue",
  );
  assert.match(page.html, /zh-TW<span class="tabular-nums">40%<\/span>/);
});

test("the queue band offers Run all while jobs wait, and is absent when nothing is queued", () => {
  const waiting = render(configured);
  assert.ok(waiting.text.includes("Queue idle 1 more in queue ▶ Run All"));

  const translating = { ...job(4, "Episode 04.en.srt", "translating"), completed_cues: 40 };
  const running = render([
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

  const idle = render([noJobs, settings, library([episode])]);
  assert.ok(!idle.text.includes("Queue idle"));
  assert.ok(!idle.buttons.includes("▶ Run All"));
});

const waitingQueue = (wait: Pick<QueueStatus, "waitingForGpu" | "waitingForConnection">): QuerySeed[number] => [
  ["queue-status"],
  {
    running: false,
    ...wait,
    currentJobId: null,
    currentJob: null,
    activeConnections: [],
    pendingCount: 1,
    watcherRunning: false,
    runOnly: null,
    dependencyWaits: [],
  } satisfies QueueStatus,
];

test("on a phone the queue band waits until something runs or waits; on desktop it names the next scan", () => {
  const watching = [["watcher-status"], { running: true, pollIntervalMinutes: 5, nextScanAt: null }] as const;
  const idle: QuerySeed = [noJobs, settings, library([episode]), watching];
  assert.ok(render(idle).text.includes("Queue idle"));
  assert.ok(!render(idle, "/", true).text.includes("Queue idle"));
  const waiting = render([...configured, watching], "/", true).text;
  assert.ok(waiting.includes("Queue idle") && waiting.includes("1 more in queue"), "a waiting file brings it back");
});

test("the queue band offers Stop while a run waits for the shared GPU", () => {
  const page = render([...configured, waitingQueue({ waitingForGpu: true, waitingForConnection: false })]);
  assert.ok(page.text.includes("Waiting for the GPU 1 more in queue ⏹ Stop"));
  assert.ok(page.buttons.includes("⏹ Stop"));
  assert.ok(!page.buttons.includes("▶ Run All"));
});

test("the queue band says the queue waits for an LLM connection and offers Stop, on a phone too", () => {
  for (const isMobile of [false, true]) {
    const page = render(
      [...configured, waitingQueue({ waitingForGpu: false, waitingForConnection: true })],
      "/",
      isMobile,
    );
    assert.ok(page.text.includes("Waiting for an LLM connection 1 more in queue ⏹ Stop"));
    assert.ok(page.buttons.includes("⏹ Stop"));
    assert.ok(!page.buttons.includes("▶ Run All"));
  }
});

test("a failed scan shows its error with Retry, not rows, chips or checkboxes made from the jobs alone", () => {
  for (const isMobile of [false, true]) {
    const page = render(
      [...configured.slice(0, 3), [["library"], new SeededError("MEDIA_DIR is not readable")]],
      "/?status=all",
      isMobile,
    );
    assert.ok(page.text.includes("The library could not be loaded: MEDIA_DIR is not readable"));
    assert.ok(page.buttons.includes("Retry"));
    for (const name of ["Episode 01.en.srt", "Episode 02.en.srt", "Episode 03.en.srt"]) {
      assert.ok(!page.text.includes(name), `no row for ${name}`);
    }
    assert.deepEqual(chips(page).labels, []);
    assert.doesNotMatch(page.html, /type="checkbox"/);
    assert.ok(!page.buttons.includes("More actions"), "nothing to act on");
  }
});

test("a scan whose refresh fails keeps the files it listed and says the refresh failed, with Retry", () => {
  const listed = { files: [episode], newJobs: 0, totalSubtitles: 1 };
  const page = render([...configured.slice(0, 3), [["library"], new SeededError("offline", listed)]], "/?status=all");
  assert.ok(page.text.includes("Could not refresh the library: offline"));
  assert.ok(!page.text.includes("The library could not be loaded"));
  assert.ok(page.buttons.includes("Retry"));
  assert.ok(page.text.includes(episode.videoName!), "the earlier scan's file stays");
  assert.equal(chips(page).chosen, "All 4");
});

test("the list shows skeleton rows, not the empty hint, before the first jobs response", () => {
  const seed: QuerySeed = [[["tasks"], [zhTask]], [["settings"], { _llm_configured: true }], library([episode])];
  for (const isMobile of [false, true]) {
    const page = render(seed, "/", isMobile);
    assert.ok(page.text.includes("Loading…"));
    assert.ok(!page.text.includes("Nothing here yet"));
    assert.ok(!page.text.includes(episode.videoName!), "no row before its state is known");
    assert.match(page.html, /aria-busy="true"/);
  }
});

test("files stay listed when job statuses fail, without made-up states, filters or actions", () => {
  for (const isMobile of [false, true]) {
    const page = render(
      [settings, library([episode]), [["jobs"], new SeededError("offline")]],
      "/?status=error",
      isMobile,
    );
    assert.ok(page.text.includes(episode.videoName!));
    assert.ok(page.text.includes("Could not load the job queue: offline"));
    assert.ok(page.text.includes("Job statuses and file details are unavailable"));
    assert.ok(page.buttons.includes("Retry"));
    assert.deepEqual(chips(page).labels, []);
    assert.deepEqual(rowActions(page, episode.videoName!), [], "no row actions on unknown states");
    assert.doesNotMatch(page.html, /<\/svg>chi/);
    assert.match(page.html, /disabled=""[^>]*title=/);
  }
});

test("the phone header carries the LLM status beside Scan", () => {
  const llmStatus = {
    mode: "fallback",
    connections: [
      { id: "desk", label: "Desk GPU", model: "qwen", host: "10.0.0.5:1234", state: "in_use", jobIds: [4] },
      { id: "spare", label: "Spare box", model: "gemma", host: "10.0.0.6:1234", state: "offline", jobIds: [] },
    ],
  };
  const page = render([...configured, [["llm-status"], llmStatus]], "/", true);
  assert.equal(page.buttons[0], "Translating on Desk GPU 1 offline");
  assert.ok(page.buttons.includes("Scan"));
  assert.ok(page.buttons.includes("▶ Run All"));
});

const folderTree = [
  ["library", "folder-tree"],
  {
    root: {
      name: "",
      path: "",
      counts: { videos: 2, subtitles: 1, pendingJobs: 0, completeJobs: 0, errorJobs: 0 },
      children: [
        {
          name: "TV",
          path: "TV",
          counts: { videos: 1, subtitles: 1, pendingJobs: 0, completeJobs: 0, errorJobs: 0 },
          children: [],
        },
      ],
    },
  },
] as const;

test("on a phone the folder and its summary wait behind one Folders button above the list", () => {
  const seed: QuerySeed = [noJobs, settings, library([episode, bare]), folderTree];
  const phone = render(seed, "/?folder=TV", true);
  assert.ok(phone.html.includes('aria-label="Folders: TV"'));
  assert.ok(!phone.buttons.some((label) => label.includes("Folder settings")), "the folder summary is in the drawer");
  assert.ok(!phone.text.includes("1 file · 1 video"));

  const desktop = render(seed, "/?folder=TV");
  assert.ok(desktop.text.includes("1 file · 1 video"), "the folder header counts files and videos");
  assert.ok(!desktop.html.includes('aria-label="Folders: TV"'));
  assert.ok(desktop.text.includes("All files 2"), "the sidebar counts the same rows");
});

test("only the queue band offers to run a pending translation", () => {
  const page = render([
    ...configured,
    [["jobs"], { jobs: [job(3, "Episode 03.en.srt", "pending")], queueRunning: false, currentJobId: null }],
  ]);
  assert.ok(page.buttons.includes("▶ Run All"));
  for (const finished of [
    "Setup checklist",
    "Run queue",
    "LLM connection",
    "Translation targets",
    "Media discovered",
  ]) {
    assert.ok(!page.text.includes(finished), `${finished} is done and hidden`);
  }
});

test("a fresh install shows only the next setup action", () => {
  const page = render([noJobs, [["tasks"], []], [["settings"], {}], library([])]);
  assert.ok(page.text.includes("Setup checklist · 0 of 3 done LLM connection"));
  assert.ok(page.links.includes("Open Settings"));
  assert.ok(!page.links.includes("Open Translations"));
  assert.ok(!page.buttons.includes("Run queue"));
  const targets = render([noJobs, [["tasks"], []], [["settings"], { _llm_configured: true }], library([episode])]);
  assert.ok(targets.text.includes("Setup checklist · 2 of 3 done Translation targets"));
  assert.ok(targets.links.includes("Open Translations"));
});

test("a populated preview has one scan action and no prompt to discover its files or run an empty queue", () => {
  for (const isMobile of [false, true]) {
    const page = render([...configured, noJobs], "/", isMobile);
    assert.ok(page.buttons.includes("Review scan"));
    assert.ok(!page.buttons.includes("Scan"));
    assert.doesNotMatch(page.text, /Media discovered|Run queue|Run All|Setup checklist/);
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

test("the sort is a labelled control on desktop and phones, and the URL's sort orders the rows", () => {
  const second = { ...episode, videoPath: "/media/Alpha.mkv", videoName: "Alpha.mkv" };
  for (const isMobile of [false, true]) {
    const page = render([settings, noJobs, library([second, episode])], "/?status=all&sort=name-desc", isMobile);
    assert.match(page.html, /<label for="library-file-sort"[^>]*>Sort files<\/label>/);
    for (const label of ["Name: A–Z", "Name: Z–A", "Date modified: newest first", "Date modified: oldest first"]) {
      assert.ok(page.html.includes(label), label);
    }
    assert.match(page.html, /value="name-desc" selected=""/);
    assert.ok(page.html.indexOf(episode.videoName!) < page.html.indexOf("Alpha.mkv"));
  }
});

test("a folder named all shows finished files in that subtree only", () => {
  const jobs = [
    { ...job(1, "Root.en.srt", "done"), srt_path: "/media/all/Root.en.srt" },
    { ...job(2, "Child.en.srt", "done"), srt_path: "/media/all/nested/Child.en.srt" },
    job(3, "Sibling.en.srt", "done"),
  ];
  const seed: QuerySeed = [...configured, [["jobs"], { jobs, queueRunning: false, currentJobId: null }]];
  assert.match(render(seed, "/?folder=all&status=done").text, /Sibling\.en\.srt/);

  const scoped = render(seed, "/?folder=all&folderScope=path&status=done");
  assert.match(scoped.text, /Root\.en\.srt/);
  assert.match(scoped.text, /Child\.en\.srt/);
  assert.doesNotMatch(scoped.text, /Sibling\.en\.srt/);
  assert.equal(chips(scoped).chosen, "Done 2");
});

/** A downloaded talk's job: the library scan skips the download folder, so its files reach the Library through their jobs only. */
const talk = (folder: string, id: number, name: string) =>
  makeJob({
    id,
    srt_path: `/media/${folder}/AI/${name}.en.srt`,
    output_path: `/media/${folder}/AI/${name}.zh-TW.srt`,
    video_path: `/media/${folder}/AI/${name}.m4a`,
    status: "done",
    target_lang: "Traditional Chinese",
    lang_code: "zh-TW",
  });
const folder = (path: string, children: object[] = []) => ({
  name: path.split("/").pop(),
  path,
  counts: { videos: 0, subtitles: 0, pendingJobs: 0, completeJobs: 0, errorJobs: 0 },
  children,
});
/** The folder sidebar's text, entry by entry. */
const sidebar = (page: { html: string }) =>
  (page.html.match(/<nav aria-label="Folders"[^>]*>([\s\S]*?)<\/nav>/)?.[1] ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Renders with these sidebar branches open, as this browser remembers them. */
function withOpenFolders<T>(open: string[], draw: () => T): T {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const stored = new Map([["subsmelt.library.folders.open", JSON.stringify(open)]]);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => stored.get(key) ?? null, setItem: () => {} },
  });
  try {
    return draw();
  } finally {
    if (saved) Object.defineProperty(globalThis, "localStorage", saved);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
}

test("files in the YouTube download folder have a sidebar entry of their own, and the folders add up to All files", () => {
  const seed: QuerySeed = [
    [
      ["jobs"],
      {
        jobs: [talk("YouTube Downloads", 11, "Talk one"), talk("YouTube Downloads", 12, "Talk two")],
        queueRunning: false,
        currentJobId: null,
      },
    ],
    [["settings"], { _media_dir: "/media", youtube_download_dir: "YouTube Downloads" }],
    library([episode]),
    [["library", "folder-tree"], { root: folder("", [folder("TV", [folder("TV/Severance")])]) }],
  ];

  const page = render(seed, "/?status=all");
  assert.equal(sidebar(page), "All files 3 Folders TV 1 YouTube downloads 2");
  assert.match(page.html, /title="YouTube Downloads"[^>]*>(?:(?!<\/button>)[\s\S])*YouTube downloads/);

  const downloads = render(seed, "/?folder=YouTube%20Downloads&status=all");
  assert.deepEqual(chips(downloads).labels, ["All 2", "Done 2"]);
  assert.ok(downloads.text.includes("Talk one.en.srt"));
});

test("a YouTube download folder inside another folder sits under it, so the top-level folders still add up to All files", () => {
  const seed: QuerySeed = [
    [
      ["jobs"],
      {
        jobs: [talk("Downloads/YouTube", 11, "Talk one"), talk("Downloads/YouTube", 12, "Talk two")],
        queueRunning: false,
        currentJobId: null,
      },
    ],
    [["settings"], { _media_dir: "/media", youtube_download_dir: "Downloads/YouTube" }],
    library([episode]),
    [
      ["library", "folder-tree"],
      {
        root: folder("", [
          folder("Downloads", [
            folder("Downloads/Sibling"),
            folder("Downloads/YouTube", [folder("Downloads/YouTube/AI")]),
          ]),
          folder("TV", [folder("TV/Severance")]),
        ]),
      },
    ],
  ];

  assert.equal(sidebar(render(seed, "/?status=all")), "All files 3 Folders Downloads 2 TV 1");
  const opened = withOpenFolders(["Downloads"], () => render(seed, "/?status=all"));
  assert.equal(sidebar(opened), "All files 3 Folders Downloads 2 Sibling 0 YouTube downloads 2 TV 1");
  assert.match(opened.html, /title="Downloads\/YouTube"[^>]*>(?:(?!<\/button>)[\s\S])*YouTube downloads/);

  const withoutTree = seed.map(([key, value]) =>
    key[1] === "folder-tree" ? [key, { root: folder("", [folder("TV", [folder("TV/Severance")])]) }] : [key, value],
  ) as QuerySeed;
  assert.equal(sidebar(render(withoutTree, "/?status=all")), "All files 3 Folders TV 1 YouTube downloads 2");
});

const sttOn = [["settings"], { _media_dir: "/media", transcription_enabled: "1" }] as const;
const historyKey = ["transcription-history", 20];

test("with transcription on the Library has Files and Transcriptions tabs; with it off, a Transcriptions link opens Files", () => {
  const tabs = (page: { html: string }) =>
    Array.from(
      page.html.matchAll(/<button\b[^>]*role="tab"[^>]*aria-selected="(true|false)"[^>]*>([\s\S]*?)<\/button>/g),
      ([, selected, inner]) => `${inner.replace(/<[^>]+>/g, "").trim()}${selected === "true" ? " (selected)" : ""}`,
    );
  assert.deepEqual(tabs(render([noJobs, sttOn, library([episode])], "/?status=all")), [
    "Files (selected)",
    "Transcriptions",
  ]);
  assert.deepEqual(
    tabs(render([noJobs, sttOn, library([episode]), [historyKey, { attempts: [] }]], "/?view=transcriptions")),
    ["Files", "Transcriptions (selected)"],
  );
  const off = render([noJobs, settings, library([episode])], "/?view=transcriptions&status=all");
  assert.deepEqual(tabs(off), []);
  assert.ok(off.text.includes(episode.videoName!), "the file list shows instead");
});

test("the Transcriptions tab shows placeholder rows while the history loads, not an empty history", () => {
  for (const isMobile of [false, true]) {
    const page = render([noJobs, sttOn, library([episode])], "/?view=transcriptions", isMobile);
    assert.match(page.html, /aria-busy="true"/);
    assert.ok(page.text.includes("Loading…"));
    assert.ok(!page.text.includes("No transcription attempts yet"));
    assert.ok(!page.text.includes(episode.videoName!), "the file list is not shown under it");
  }
});

test("a history that fails to load says what failed and offers Retry, not an empty history", () => {
  const page = render(
    [noJobs, sttOn, library([episode]), [historyKey, new SeededError("offline")]],
    "/?view=transcriptions",
  );
  assert.ok(page.text.includes("Could not load recent transcriptions: offline"));
  assert.ok(page.buttons.includes("Retry"));
  assert.ok(!page.text.includes("No transcription attempts yet"));
  assert.doesNotMatch(page.html, /aria-busy="true"/);
});

test("an empty history says how a transcription gets here and offers the videos still without subtitles", () => {
  const page = render([noJobs, sttOn, library([episode]), [historyKey, { attempts: [] }]], "/?view=transcriptions");
  assert.ok(page.text.includes("No transcription attempts yet."));
  assert.ok(page.buttons.includes("Show videos without subtitles"));
});

const attempt = {
  id: "a1",
  inputPath: "/media/Movies/Perfect.Days.mkv",
  outputPath: "/media/Movies/Perfect.Days.en.srt",
  model: "large-v3",
  language: "en",
  outputFormat: "srt",
  postAction: "transcribe_and_translate",
  status: "failed",
  startedAt: "2026-12-07T10:00:00.000Z",
  finishedAt: "2026-12-07T10:02:00.000Z",
  durationSeconds: 120,
  errorSummary: "Transcription backend timed out",
};

test("the Transcriptions tab lists each file's latest attempt with its Retry", () => {
  const page = render(
    [noJobs, sttOn, library([episode]), [historyKey, { attempts: [attempt] }]],
    "/?view=transcriptions",
  );
  assert.ok(page.text.includes("Recent transcriptions"));
  assert.ok(page.text.includes("Perfect.Days.mkv"));
  assert.ok(page.buttons.includes("Retry"));
});

test("a history whose refresh fails keeps its list and says the refresh failed, with Retry", () => {
  const page = render(
    [noJobs, sttOn, library([episode]), [historyKey, new SeededError("offline", { attempts: [attempt] })]],
    "/?view=transcriptions",
  );
  assert.ok(page.text.includes("Could not refresh recent transcriptions: offline"));
  assert.ok(page.text.includes("Perfect.Days.mkv"), "the list stays");
  assert.ok(!page.text.includes("Could not load recent transcriptions"));
});

test("a folder the scan skips says so and how to scan it, instead of offering automation or Translate folder", () => {
  const seed = (excluded: string[]): QuerySeed => [
    noJobs,
    [["settings"], { _media_dir: "/media", scan_exclude_folders: JSON.stringify(excluded) }],
    [["folder-settings"], { folders: [] }],
    library([bare]),
    folderTree,
  ];
  const skipped = render(seed(["TV"]), "/?folder=TV&status=all");
  assert.ok(skipped.text.includes("Not scanned"), "the header says the folder is not scanned");
  assert.match(skipped.html, /href="\/settings\?section=sources"/);
  assert.ok(!skipped.buttons.some((label) => label.includes("Translate folder")));
  assert.ok(!skipped.text.includes("Automation:"));
  assert.ok(!skipped.text.includes("Nothing here yet"), "the empty list says why it is empty");

  const scanned = render(seed([]), "/?folder=TV&status=all");
  assert.ok(!scanned.text.includes("Not scanned"));
  assert.ok(scanned.buttons.some((label) => label.includes("Translate folder")));
  assert.ok(scanned.text.includes("Automation:"));
});

test("the Library header's link to Convert says it translates a file", () => {
  const page = render([noJobs, settings, library([episode])]);
  assert.ok(page.links.includes("Translate a file…"), page.links.join(" | "));
  assert.ok(!page.links.includes("Upload file"));
});
