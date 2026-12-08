import fs from "node:fs";
import path from "node:path";

/** The kernel's mount table of this process; absent off Linux. Tests point SUBSMELT_MOUNTINFO at a fake one. */
export function readMountinfo(): string | null {
  try {
    return fs.readFileSync(process.env.SUBSMELT_MOUNTINFO ?? "/proc/self/mountinfo", "utf8");
  } catch {
    return null;
  }
}

/**
 * The filesystem type of each mount point in mountinfo text. The fifth field
 * is the mount point, with space, tab, newline and backslash written in octal;
 * the type follows the " - " separator.
 */
function mountTypes(mountinfo: string): Map<string, string> {
  const types = new Map<string, string>();
  for (const line of mountinfo.split("\n")) {
    const [fields, after] = line.split(" - ");
    const point = fields.split(" ")[4];
    if (point && after)
      types.set(
        point.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))),
        after.split(" ")[0],
      );
  }
  return types;
}

/**
 * Whether `folder` lies in the container's own filesystem: no folder from it
 * up to `/` is a mount point other than `/` itself, and `/` is the overlay a
 * container runs on. Files written there vanish when the container is
 * recreated. False when there is no mount table to read.
 */
export function inContainerFilesystem(folder: string, mountinfo = readMountinfo()): boolean {
  if (mountinfo === null) return false;
  const types = mountTypes(mountinfo);
  let dir = path.resolve(folder);
  while (dir !== "/" && !types.has(dir)) dir = path.dirname(dir);
  return dir === "/" && types.get("/") === "overlay";
}
