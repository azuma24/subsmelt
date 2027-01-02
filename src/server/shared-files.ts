import fs from "node:fs";
import path from "node:path";

/**
 * Permissions for what the server writes into media and notes folders.
 *
 * The container runs as root, so with the default umask its subtitles,
 * transcripts, downloads and notes came out 644 (folders 755), owned by root:
 * read-only to the person editing them from another computer over a share.
 * Only these outputs are opened up; app state (database, config, cookies,
 * logs) keeps the default permissions.
 */
const SHARED_FILE_MODE = 0o666;
const SHARED_DIR_MODE = 0o777;

/** Best-effort: some network filesystems ignore chmod. */
export function shareFile(file: string): void {
  try {
    fs.chmodSync(file, SHARED_FILE_MODE);
  } catch {}
}

/** mkdir -p that opens up only the folders it creates, not existing parents. */
export function mkdirShared(dir: string): void {
  const firstCreated = fs.mkdirSync(dir, { recursive: true });
  if (!firstCreated) return;
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    try {
      fs.chmodSync(current, SHARED_DIR_MODE);
    } catch {}
    if (current === path.resolve(firstCreated) || current === path.dirname(current)) break;
  }
}

/** Stage privately on the destination filesystem, then replace the directory entry. */
export function writeFileAtomically(file: string, content: string, shared = false): void {
  const parent = fs.realpathSync(path.dirname(file));
  const staging = fs.mkdtempSync(path.join(parent, ".subsmelt-write-"));
  const temporary = path.join(staging, "content");
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(fd, content, "utf8");
      if (shared) {
        try {
          fs.fchmodSync(fd, SHARED_FILE_MODE);
        } catch {
          // Some network filesystems ignore chmod.
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, path.join(parent, path.basename(file)));
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export function transcriptConflict(file: string): Error {
  return new Error(`${path.basename(file)} is already there. Rename it or confirm replacement before trying again.`);
}

/** A competing writer can take either name while Whisper runs. Never rename onto an unconfirmed path. */
export async function createTranscript(staged: string, finalPath: string): Promise<void> {
  try {
    try {
      await fs.promises.link(staged, finalPath);
    } catch (error) {
      // Shares without hard links cannot publish atomically. An exclusive copy still
      // refuses an occupied destination and lets Node clean up a failed copy.
      const code = (error as NodeJS.ErrnoException).code;
      if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV"].includes(code ?? "")) throw error;
      await fs.promises.copyFile(staged, finalPath, fs.constants.COPYFILE_EXCL);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw transcriptConflict(finalPath);
    throw error;
  }
}

// What a share answers when it has no hard links.
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK"]);

/**
 * Gives a finished, staged file its name, or throws EEXIST when the name is
 * taken. Without hard links an empty file claims the name first and the staged
 * one replaces it, so a reader sees nothing, an empty file or the whole one.
 */
export async function claimFileName(staged: string, finalPath: string): Promise<void> {
  try {
    await fs.promises.link(staged, finalPath);
    return;
  } catch (error) {
    if (!NO_HARD_LINKS.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
  await (await fs.promises.open(finalPath, "wx")).close();
  try {
    await fs.promises.rename(staged, finalPath);
  } catch (error) {
    await fs.promises.rm(finalPath, { force: true });
    throw error;
  }
}
