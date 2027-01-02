const EMBEDDED_VIDEO = /\.(mkv|mp4|m4v|mov|webm)$/i;

export function canProbeEmbeddedSubtitles(videoPath: string): boolean {
  return EMBEDDED_VIDEO.test(videoPath);
}

/**
 * What a track holds. Only "full" and "sdh" carry the whole dialogue, so only
 * they are ever chosen without being asked for. "signs" also covers a track
 * with too few lines for the film's length, which is a forced track nobody flagged.
 */
export const TRACK_KINDS = ["full", "sdh", "forced", "signs", "commentary"] as const;
export type TrackKind = (typeof TRACK_KINDS)[number];

export interface EmbeddedSubtitleTrack {
  index: number;
  codec: string;
  /** The container's own language tag. */
  language: string | null;
  /**
   * The language SubSmelt reads it as, from the tag, the title and, when those
   * leave it open, the text. "zh" is Chinese whose script could not be told.
   */
  resolvedLanguage: string | null;
  title: string | null;
  isDefault: boolean;
  isForced: boolean;
  isHearingImpaired: boolean;
  isBitmap: boolean;
  cues: number | null;
  format: "srt" | "ass" | "ssa" | "vtt" | null;
  kind: TrackKind;
}

export interface EmbeddedSubtitleProbe {
  revision: string;
  tracks: EmbeddedSubtitleTrack[];
}

/** A track as the Library's panel lists it. */
export interface ListedEmbeddedTrack extends EmbeddedSubtitleTrack {
  /** The file this track is saved as, or null for a track that cannot be extracted. */
  fileName: string | null;
  /** That name on disk: written from this track, there from elsewhere, or free. */
  fileState: "extracted" | "taken" | "free";
}

export interface EmbeddedSubtitleList {
  revision: string;
  tracks: ListedEmbeddedTrack[];
  /** False when SubSmelt may not write beside the video. */
  writable: boolean;
  /** This video's place in the extraction queue, or how its last extraction failed. */
  extraction: { state: ExtractionState; error: string | null } | null;
}

export interface EmbeddedTrackPreview {
  lines: { start: string; end: string; text: string }[];
  /** How many minutes of the video were read for it. */
  minutes: number;
}

/** A finished extraction leaves the queue; its files say what it did. */
export type ExtractionState = "pending" | "running" | "error";

/** What became of one track of an extraction. A file already there is never replaced. */
export interface ExtractedTrack {
  /** The track's stream index. */
  track: number;
  file: string;
  result: "saved" | "exists" | "failed";
  error?: string;
}

/** The extraction queue while it has work: the videos asked for since it last stood empty. */
export interface ExtractionStatus {
  total: number;
  done: number;
  failed: number;
  /** The names of the videos being read now. */
  running: string[];
}

/** Which tracks a bulk extraction takes: what translation needs, the languages in Settings, or every text track. */
export const EXTRACTION_CHOICES = ["needed", "languages", "all"] as const;
export type ExtractionChoice = (typeof EXTRACTION_CHOICES)[number];

export type ExtractionRequest = { choice: ExtractionChoice } & (
  | { folder: string; scope: "folder" | "subfolders" }
  | { videos: string[] }
);

export interface ExtractionPreview {
  videos: number;
  /** Videos with something to extract, and how many files that writes. */
  extract: { videos: number; files: number };
  /** Videos whose chosen languages are all beside them already. */
  alreadySaved: number;
  /** Videos with image tracks only, which would need OCR. */
  pictureOnly: number;
  /** Videos without a text track that fits the choice. */
  noTrack: number;
  unreadable: number;
  notWritable: number;
  /** The first files that would be written, to check before starting. */
  examples: { video: string; files: string[] }[];
}

/** Language codes of the "Languages to extract" setting, in the order they were typed. */
export function parseLanguageList(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[,;\s]+/)
        .map((code) => code.trim())
        .filter(Boolean),
    ),
  ];
}
