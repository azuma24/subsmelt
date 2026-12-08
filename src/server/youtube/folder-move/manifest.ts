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

/** A file as one reading of the disk found it. */
export interface Sighted extends Found {
  /** The same for every name of one file, so a file under two names is told from two files that look alike. */
  id: string;
}

/** Something that is not a file holds the path: a folder, a link. It is never the file a move listed. */
export const OBSTACLE = "obstacle";
export type Occupant = Sighted | typeof OBSTACLE;

/** What is found at the paths a manifest names, keyed by pathKey. A path it lacks is free. */
export type Listing = ReadonlyMap<string, Occupant>;

export const pathKey = (tree: Tree, rel: string): string => `${tree}\n${rel}`;
