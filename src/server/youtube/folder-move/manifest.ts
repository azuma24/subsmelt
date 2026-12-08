import type { FolderMoveTree } from "../../../shared/youtube-folders.js";

export type Tree = FolderMoveTree;
export const TREES: readonly Tree[] = ["media", "notes", "originals"];

/** Where each tree's relative paths start on disk. */
export type Roots = Record<Tree, string>;

/** What tells one file from another of the same name: a rename within a disk changes neither. */
export interface Found {
  size: number;
  mtimeMs: number;
}

/** One file the move relocates, with paths relative to its tree's root and what it looked like before the move. */
export interface ManifestEntry extends Found {
  tree: Tree;
  from: string;
  to: string;
}

/** The files found at the paths a manifest names, keyed by pathKey. A path it lacks holds no file. */
export type Listing = ReadonlyMap<string, Found>;

export const pathKey = (tree: Tree, rel: string): string => `${tree}\n${rel}`;
