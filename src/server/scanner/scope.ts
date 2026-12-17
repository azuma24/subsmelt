import path from "node:path";
import { getTasks, type TranslationTask } from "../config.js";
import type { FolderPolicy } from "../folder-settings.js";
import type { LeftAlone } from "../../shared/scan.js";
import { mediaRelativePath } from "./walk.js";

/** The tasks and folder settings one walk plans with, and the one video a walk may be limited to. */
export class ScanScope {
  readonly mediaRoot: string;
  readonly tasksById: Map<number, TranslationTask>;
  /**
   * Every task, enabled or not, for telling outputs from sources. A disabled
   * task's translation is still a translation, and read as a source it would
   * show its video twice and translate the same language again.
   */
  readonly outputDetectTasks: TranslationTask[];
  private readonly enabledTasks: TranslationTask[];

  constructor(
    mediaDir: string,
    readonly policy: FolderPolicy,
    readonly translateVideo?: string,
  ) {
    const tasks = getTasks();
    this.mediaRoot = path.resolve(mediaDir);
    // A task restored without its language translates nothing, even where a folder chose it.
    this.enabledTasks = tasks.filter((t: TranslationTask) => t.enabled && !t.restored);
    this.tasksById = new Map(tasks.map((task) => [task.id, task]));
    this.outputDetectTasks = [
      ...this.enabledTasks,
      ...tasks.filter((t: TranslationTask) => !this.enabledTasks.some((e: TranslationTask) => e.id === t.id)),
    ];
  }

  folderOf(file: string): string {
    return mediaRelativePath(this.mediaRoot, path.dirname(file));
  }

  /** The enabled tasks, plus the extra tasks the folder's settings add. */
  tasksFor(folder: string): TranslationTask[] {
    const tasks = [...this.enabledTasks];
    for (const { taskId } of this.policy.at(folder).extraTasks) {
      const task = this.tasksById.get(taskId);
      if (task && !task.restored && !tasks.some((entry) => entry.id === taskId)) tasks.push(task);
    }
    return tasks;
  }

  /** Why automation skips this file, or undefined; the one video a walk is limited to is never skipped. */
  leftAlone(item: string): LeftAlone | undefined {
    return this.translateVideo && path.resolve(item) === this.translateVideo ? undefined : this.policy.leftAlone(item);
  }
}
