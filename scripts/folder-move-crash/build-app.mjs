// Builds the server into a folder of its own, so the harness never runs the dist a live app or another
// checkout serves from. The folder gets what run.mjs starts: dist/, package.json, node_modules (a link) and
// the fake yt-dlp.
// Usage: node scripts/folder-move-crash/build-app.mjs <dir>
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FAKE_YTDLP = "src/server/youtube/fake-yt-dlp.mjs";

export function buildApp(app) {
  fs.rmSync(app, { recursive: true, force: true });
  fs.mkdirSync(path.join(app, path.dirname(FAKE_YTDLP)), { recursive: true });
  execFileSync("npx", ["tsc", "-p", "tsconfig.server.build.json", "--outDir", path.join(app, "dist")], {
    cwd: REPO,
    stdio: "inherit",
  });
  fs.copyFileSync(path.join(REPO, "package.json"), path.join(app, "package.json"));
  fs.copyFileSync(path.join(REPO, FAKE_YTDLP), path.join(app, FAKE_YTDLP));
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(app, "node_modules"));
  // Which commit the build is of, and whether the server source differed from it, for every number reported.
  const git = (...args) => execFileSync("git", args, { cwd: REPO, encoding: "utf8" }).trim();
  const dirty = git("status", "--short", "src/server", "src/shared");
  fs.writeFileSync(
    path.join(app, "source.txt"),
    `${git("rev-parse", "--short", "HEAD")}${dirty ? " with uncommitted server changes" : ""}\n`,
  );
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw new Error("Usage: node build-app.mjs <dir>");
  console.log(buildApp(path.resolve(process.argv[2])));
}
