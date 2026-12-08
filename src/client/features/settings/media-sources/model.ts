import type { FolderNode } from "../../../types";

/** A saved list of folders the scan skips. */
export interface ScanProfile {
  id: string;
  name: string;
  scanExcludeFolders: string;
}

export const createProfileId = (): string =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

// Stored as a JSON array so a folder name may contain a comma. Settings
// written before 0.6.0 hold a comma-separated list, which still reads.
export const parseFolders = (raw: string): string[] => {
  if (raw.trim().startsWith("[")) {
    try {
      const value = JSON.parse(raw);
      if (Array.isArray(value)) return value.filter((f): f is string => typeof f === "string" && f.trim().length > 0);
    } catch {
      /* not JSON after all; read it as the legacy list */
    }
  }
  return raw
    .split(",")
    .map((f) => f.trim())
    .filter(Boolean);
};

export const serializeFolders = (folders: string[]): string =>
  JSON.stringify(Array.from(new Set(folders)).filter(Boolean));

export const parseProfiles = (raw: string): ScanProfile[] => {
  try {
    const value = JSON.parse(raw || "[]");
    if (!Array.isArray(value)) return [];
    return value
      .map((profile) => ({
        id: typeof profile.id === "string" ? profile.id : createProfileId(),
        name: typeof profile.name === "string" ? profile.name : "",
        scanExcludeFolders: typeof profile.scanExcludeFolders === "string" ? profile.scanExcludeFolders : "",
      }))
      .filter((profile) => profile.name.trim().length > 0);
  } catch {
    return [];
  }
};

export const serializeProfiles = (profiles: ScanProfile[]): string =>
  JSON.stringify(
    profiles.map((profile) => ({
      id: profile.id,
      name: profile.name,
      scanExcludeFolders: profile.scanExcludeFolders,
    })),
  );

export function flattenFolderTree(nodes: FolderNode[], results: string[] = []): string[] {
  nodes.forEach((node) => {
    results.push(node.path);
    flattenFolderTree(node.children, results);
  });
  return results;
}

export function pathMatchesScope(path: string, folders: string[]): boolean {
  return folders.some((folder) => path === folder || path.startsWith(`${folder}/`));
}

export function hasDescendant(path: string, folders: string[]): boolean {
  return folders.some((folder) => folder.startsWith(`${path}/`));
}

export function withoutPathAndDescendants(folders: string[], path: string): string[] {
  return folders.filter((folder) => folder !== path && !folder.startsWith(`${path}/`));
}

export function isScanned(excluded: string[], path: string): boolean {
  return !pathMatchesScope(path, excluded);
}

/** The exclude list with `folder` allowed again, or excluded with everything in it. */
export function toggleExcluded(excluded: string[], folder: string): string {
  const others = withoutPathAndDescendants(excluded, folder);
  return serializeFolders(excluded.includes(folder) ? others : [...others, folder]);
}

/** The skipped folder that `path` sits inside, which decides whether it is scanned. */
export function skippingAncestor(excluded: string[], path: string): string | undefined {
  return excluded.find((folder) => path.startsWith(`${folder}/`));
}
