import fs from "node:fs";
import path from "node:path";
import { DEFAULT_OUTPUT_PATTERN, preferredChinese } from "../config.js";
import { fileLangCodes } from "../language-codes.js";
import { caseKey } from "../media-paths.js";
import { native } from "../native.js";
import { stripLangSuffix, taskOutputNames } from "../output-names.js";

type OutputTask = Parameters<typeof taskOutputNames>[1];

/** The standard pattern only varies by language. Expand all spellings once per walk. */
function standardSuffixes(tasks: OutputTask[], files: string[]): string[] | null {
  if (tasks.some((task) => task.output_pattern !== DEFAULT_OUTPUT_PATTERN)) return null;
  const preferred = preferredChinese();
  const codes = tasks.flatMap((task) => fileLangCodes(task, preferred));
  if (codes.some((code) => !/^[a-z0-9_-]+$/i.test(code))) return null;
  // Keep the complete pattern substitution for embedded placeholders and
  // context-sensitive lowercasing (Greek sigma). Lone surrogates cannot cross UTF-8.
  if (files.some((file) => file.includes("{{") || /[Σ\uD800-\uDFFF]/u.test(file))) return null;
  return [...new Set(codes.map((code) => `.${code.toLowerCase()}.srt`))];
}

function matchOutputs(byKey: Map<string, string>, tasks: OutputTask[]): Map<string, Set<string>> {
  const keys = [...byKey.keys()];
  const files = [...byKey.values()];
  const suffixes = standardSuffixes(tasks, files);
  const stems =
    suffixes &&
    files.map((file, i) => {
      const prefix = keys[i].slice(0, keys[i].lastIndexOf(path.sep) + 1);
      return prefix + stripLangSuffix(path.parse(file).name).toLowerCase();
    });
  const matches = new Map<string, Set<string>>();
  const add = (key: string, output: string) => {
    const outputs = matches.get(key);
    if (outputs) outputs.add(output);
    else matches.set(key, new Set([output]));
  };
  if (native && stems && suffixes) {
    const pairs = native.matchTaskOutputs(keys, stems, suffixes);
    for (let i = 0; i < pairs.length; i += 2) add(keys[pairs[i]], keys[pairs[i + 1]]);
    return matches;
  }
  for (const [i, file] of files.entries()) {
    const key = keys[i];
    if (stems && suffixes) {
      for (const suffix of suffixes) {
        const output = stems[i] + suffix;
        if (output !== key && byKey.has(output)) add(key, output);
      }
    } else {
      const dir = path.dirname(file);
      for (const task of tasks) {
        for (const name of taskOutputNames(file, task)) {
          const output = caseKey(path.join(dir, name));
          if (output !== key && byKey.has(output)) add(key, output);
        }
      }
    }
  }
  return matches;
}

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
export function findTaskOutputs(srtFiles: string[], tasks: OutputTask[]): Set<string> {
  if (srtFiles.length < 2 || tasks.length === 0) return new Set();
  const keys = srtFiles.map(caseKey);
  const byKey = new Map(srtFiles.map((file, i) => [keys[i], file]));
  const producedBy = matchOutputs(byKey, tasks);
  const mtimes = new Map<string, number>();
  const mtime = (file: string) => {
    if (!mtimes.has(file)) mtimes.set(file, mtimeOf(file));
    return mtimes.get(file)!;
  };
  const olderThan = (a: string, b: string) =>
    mtime(a) - mtime(b) || path.basename(a).length - path.basename(b).length || (a < b ? -1 : 1);

  const outputs = new Set<string>();
  for (const [i, source] of srtFiles.entries()) {
    const candidates = producedBy.get(keys[i]);
    if (!candidates) continue;
    for (const output of candidates) {
      const outputFile = byKey.get(output)!;
      const mutual = producedBy.get(output)?.has(keys[i]) ?? false;
      if (!mutual || olderThan(source, outputFile) < 0) outputs.add(output);
    }
  }
  return outputs;
}
