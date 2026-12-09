export interface ReplacedFile {
  path: string;
  name: string;
  editedSince: boolean;
  stamp: string;
}

export interface TranscriptOnDisk extends ReplacedFile {
  language: string | null;
}

export interface ReplacedTranslation extends ReplacedFile {
  targetLang: string;
}

export type AgainBlocker =
  | { code: "translation_active"; name: string }
  | { code: "transcription_active" }
  | { code: "target_exists"; name: string };

export interface TranscribeAgainPlan {
  transcript: TranscriptOnDisk;
  newName: string | null;
  translations: ReplacedTranslation[];
  blocker: AgainBlocker | null;
}

export interface TranscribeAgainRequest {
  video: string;
  transcript: string;
  language: string;
  confirmed: Array<{ path: string; stamp: string }>;
}

export interface TranscribeAgainOutcome {
  from: string;
  to: string;
  removed: string[];
  kept: string[];
  queued: number;
}
