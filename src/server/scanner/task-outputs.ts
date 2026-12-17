import fs from "node:fs";
import path from "node:path";
import { caseKey } from "../media-paths.js";
import { taskOutputNames } from "../output-names.js";

/** Modification time for ordering sources; a file that cannot be read sorts last. */
function mtimeOf(file: string): number {
  return fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Number.POSITIVE_INFINITY;
}

/**
 * The subtitles that are task outputs (by caseKey), not sources. A subtitle is
 * an output only when a sibling subtitle would produce exactly its name; a
 * source whose name merely looks like an output is still a source.
 *
 * Two subtitles can each be the other's output: with English and Chinese
 * tasks, Movie.eng.srt translates to Movie.chi.srt and back. A translation is
 * written after its source, so in such a pair only the older file produces the
 * newer one (equal times: the shorter, then the first name). That keeps exactly
 * one source in any group of mutual translations.
 */
export function findTaskOutputs(srtFiles: string[], tasks: Parameters<typeof taskOutputNames>[1][]): Set<string> {
  const producedBy = new Map<string, Set<string>>();
  for (const srtPath of srtFiles) {
    const outputs = new Set(
      tasks
        .flatMap((task) =>
          taskOutputNames(srtPath, task).map((name) => caseKey(path.join(path.dirname(srtPath), name))),
        )
        .filter((output) => output !== caseKey(srtPath)),
    );
    producedBy.set(caseKey(srtPath), outputs);
  }
  const mtimes = new Map<string, number>();
  const mtime = (file: string) => {
    if (!mtimes.has(file)) mtimes.set(file, mtimeOf(file));
    return mtimes.get(file)!;
  };
  const olderThan = (a: string, b: string) =>
    mtime(a) - mtime(b) || path.basename(a).length - path.basename(b).length || (a < b ? -1 : 1);

  const outputs = new Set<string>();
  const byKey = new Map(srtFiles.map((f) => [caseKey(f), f]));
  for (const source of srtFiles) {
    for (const output of producedBy.get(caseKey(source)) ?? []) {
      const outputFile = byKey.get(output);
      if (!outputFile) continue;
      const mutual = producedBy.get(output)?.has(caseKey(source)) ?? false;
      if (!mutual || olderThan(source, outputFile) < 0) outputs.add(output);
    }
  }
  return outputs;
}
