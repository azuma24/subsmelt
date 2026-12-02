import type { FolderNode } from "../../../types";

export type ScanMode = "recursive" | "root_only" | "selected";

export interface ScanProfile {
  id: string;
  name: string;
  scanMode: ScanMode;
  scanFolders: string;
  scanExcludeFolders: string;
}

export const SCAN_MODES: ScanMode[] = ["recursive", "root_only", "selected"];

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
        scanMode: (SCAN_MODES as string[]).includes(profile.scanMode) ? (profile.scanMode as ScanMode) : "recursive",
        scanFolders: typeof profile.scanFolders === "string" ? profile.scanFolders : "",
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
      scanMode: profile.scanMode,
      scanFolders: profile.scanFolders,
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

export function collectNodePaths(nodes: FolderNode[], results: string[] = []): string[] {
  nodes.forEach((node) => {
    results.push(node.path);
    collectNodePaths(node.children, results);
  });
  return results;
}

export function filterTree(nodes: FolderNode[], query: string): FolderNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return nodes;

  return nodes.flatMap((node) => {
    const matches = `${node.name} ${node.path}`.toLowerCase().includes(q);
    const children = filterTree(node.children, q);
    if (matches) return [node];
    if (children.length > 0) return [{ ...node, children }];
    return [];
  });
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

export interface ScanScope {
  mode: ScanMode;
  selected: string[];
  excluded: string[];
}

export type ScanScopePatch = Partial<Record<"scan_folders" | "scan_exclude_folders", string>>;

export function parseScanScope(mode: string, scanFolders: string, scanExcludeFolders: string): ScanScope {
  return {
    mode: (SCAN_MODES as string[]).includes(mode) ? (mode as ScanMode) : "recursive",
    selected: parseFolders(scanFolders),
    excluded: parseFolders(scanExcludeFolders),
  };
}

export function isScanned({ mode, selected, excluded }: ScanScope, path: string): boolean {
  if (mode === "root_only") return false;
  return (mode === "recursive" || pathMatchesScope(path, selected)) && !pathMatchesScope(path, excluded);
}

export function toggleIncluded({ selected, excluded }: ScanScope, folder: string): ScanScopePatch {
  if (excluded.includes(folder)) {
    return { scan_exclude_folders: serializeFolders(withoutPathAndDescendants(excluded, folder)) };
  }
  if (selected.includes(folder)) {
    return { scan_folders: serializeFolders(withoutPathAndDescendants(selected, folder)) };
  }
  if (pathMatchesScope(folder, selected)) {
    return { scan_exclude_folders: serializeFolders([...excluded, folder]) };
  }
  return { scan_folders: serializeFolders([...withoutPathAndDescendants(selected, folder), folder]) };
}

export function toggleExcluded({ excluded }: ScanScope, folder: string): ScanScopePatch {
  if (excluded.includes(folder)) {
    return { scan_exclude_folders: serializeFolders(withoutPathAndDescendants(excluded, folder)) };
  }
  return { scan_exclude_folders: serializeFolders([...withoutPathAndDescendants(excluded, folder), folder]) };
}

export function toggleScanned(scope: ScanScope, folder: string): ScanScopePatch {
  return scope.mode === "selected" ? toggleIncluded(scope, folder) : toggleExcluded(scope, folder);
}
