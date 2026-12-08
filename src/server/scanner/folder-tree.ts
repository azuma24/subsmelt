import fs from "node:fs";
import path from "node:path";
import type { FolderCounts, FolderNode } from "../../shared/scan.js";
import { listJobPathsAndStatuses } from "../db.js";
import { mediaRelativeDir, SUBTITLE_EXTENSIONS, VIDEO_EXTENSIONS } from "../media-paths.js";

function createEmptyCounts(): FolderCounts {
  return {
    videos: 0,
    subtitles: 0,
    pendingJobs: 0,
    completeJobs: 0,
    errorJobs: 0,
  };
}

function addCounts(a: FolderCounts, b: FolderCounts): FolderCounts {
  return {
    videos: a.videos + b.videos,
    subtitles: a.subtitles + b.subtitles,
    pendingJobs: a.pendingJobs + b.pendingJobs,
    completeJobs: a.completeJobs + b.completeJobs,
    errorJobs: a.errorJobs + b.errorJobs,
  };
}

function getJobCountsByFolder(mediaDir: string): Map<string, FolderCounts> {
  const map = new Map<string, FolderCounts>();
  for (const job of listJobPathsAndStatuses()) {
    const relativeDir = mediaRelativeDir(job.srt_path, mediaDir);
    if (relativeDir === null) continue;

    const counts = map.get(relativeDir) || createEmptyCounts();
    if (job.status === "pending") counts.pendingJobs += 1;
    if (job.status === "error") counts.errorJobs += 1;
    if (job.status === "done" || job.status === "skipped") counts.completeJobs += 1;
    map.set(relativeDir, counts);
  }
  return map;
}

async function buildFolderNode(
  dir: string,
  root: string,
  videoExts: ReadonlySet<string>,
  subtitleExts: ReadonlySet<string>,
  jobCountsByFolder: Map<string, FolderCounts>,
): Promise<FolderNode> {
  const relativePath = path.relative(root, dir).split(path.sep).join("/");
  const normalizedPath = relativePath === "." ? "" : relativePath;
  let directCounts = createEmptyCounts();
  const children: FolderNode[] = [];

  try {
    const entries = (await fs.promises.readdir(dir, { withFileTypes: true })).filter(
      (entry) => !entry.name.startsWith("."),
    );
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (videoExts.has(ext)) directCounts.videos += 1;
      if (subtitleExts.has(ext)) directCounts.subtitles += 1;
    }

    const folders = entries.filter((entry) => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of folders) {
      children.push(
        await buildFolderNode(path.join(dir, entry.name), root, videoExts, subtitleExts, jobCountsByFolder),
      );
    }
  } catch {
    // skip inaccessible directories
  }

  directCounts = addCounts(directCounts, jobCountsByFolder.get(normalizedPath) || createEmptyCounts());
  const counts = children.reduce((total, child) => addCounts(total, child.counts), directCounts);

  return {
    name: path.basename(dir),
    path: normalizedPath,
    counts,
    children,
  };
}

export async function listFolderTree(mediaDir: string): Promise<FolderNode> {
  const mediaRoot = path.resolve(mediaDir);
  const jobCountsByFolder = getJobCountsByFolder(mediaDir);
  const root = await buildFolderNode(mediaRoot, mediaRoot, VIDEO_EXTENSIONS, SUBTITLE_EXTENSIONS, jobCountsByFolder);
  return {
    name: path.basename(mediaRoot) || mediaRoot,
    path: "",
    counts: root.counts,
    children: root.children,
  };
}
