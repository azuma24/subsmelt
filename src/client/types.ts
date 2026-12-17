/**
 * The API contract lives in src/shared and is typed on both sides. This file
 * re-exports it under the names the client has used, and holds the few types
 * that exist only in the browser.
 */
export type { TranslationTask as Task } from "../shared/tasks";
export type {
  Job,
  JobConnection,
  JobPreview,
  JobsResponse,
  LogRow as LogEntry,
  PreviewLine,
  QueueStartOutcome,
  QueueStatus,
} from "../shared/jobs";
export type {
  FolderNode,
  ScanResult,
  ScannedFile,
  ScannedSubtitle as SubtitleEntry,
  ScannedTask as TaskStatus,
  ScanTaskState,
} from "../shared/scan";
export type {
  LlmConnection,
  LlmConnectionState,
  LlmConnectionStatus,
  LlmMode,
  LlmProvider,
  LlmStatus,
} from "../shared/llm";
export type {
  ModelEngine,
  ModelSupports,
  TranscribePostAction,
  TranscriptionHealth,
  TranscriptionHistoryEntry,
  TranscriptionOutputFormat,
  WhisperModelDeleteResult,
  BackendHost,
  TranscriptionHost,
  WhisperModelDescriptor,
  WhisperModelDownloadOperation,
  WhisperModelDownloadResult,
  WhisperModelInfo as WhisperModel,
} from "../shared/transcription";
export type {
  Backfill as YoutubeBackfill,
  ContentKind as YoutubeContentKind,
  FailureCause as YoutubeFailureCause,
  MediaProfile as YoutubeMedia,
  PlaylistFields as YoutubePlaylistFields,
  RetryAllResult as YoutubeRetryAllResult,
  SubtitlePlan as YoutubeSubtitlePlan,
  UserAction as YoutubeVideoAction,
  VideoStatus as YoutubeVideoStatus,
  YoutubeNotesFolder,
  YoutubeNotesSyncState,
  YoutubeSecondBrain,
  YoutubePipeline,
  YoutubePlaylistSummary as YoutubePlaylist,
  YoutubePreview,
  YoutubePreviewEntry,
  YoutubeStatus,
  YoutubeVideo,
} from "../shared/youtube";
export type {
  FinishAsFoundPlan as YoutubeFinishAsFoundPlan,
  FolderMoveCause as YoutubeFolderMoveCause,
  FolderMoveFailure as YoutubeFolderMoveFailure,
  FolderMoveRecordFault as YoutubeFolderMoveRecordFault,
  FolderMovePlan as YoutubeFolderMovePlan,
  FolderMoveRefusal as YoutubeFolderMoveRefusal,
  FolderMoveReport as YoutubeFolderMoveReport,
  FollowRef as YoutubeFollowRef,
  NamedFiles as YoutubeNamedFiles,
} from "../shared/youtube-folders";
export type {
  ChannelSharing as YoutubeChannelSharing,
  PlacementEntry as YoutubePlacementEntry,
  PlacementReport as YoutubePlacementReport,
  PlacementWait as YoutubePlacementWait,
  YoutubeChannelSummary,
} from "../shared/youtube-channels";
export type {
  UsageByKind,
  UsageByModel,
  UsageCall,
  UsageCleared,
  UsageDay,
  UsageFile,
  UsageKind,
  UsageRange,
  UsageReport,
} from "../shared/usage";
export { USAGE_KINDS, USAGE_RANGES } from "../shared/usage";
export type {
  LogBucket,
  LogCategoryCounts,
  LogCounts,
  LogLevel,
  LogProblem,
  LogSummary,
  LogSummaryRange,
} from "../shared/logs";
export { LOG_LEVELS, LOG_SUMMARY_RANGES } from "../shared/logs";
import type { Cooldown } from "../shared/youtube";

export type YoutubeCooldown = Pick<Cooldown, "until" | "cause">;

/** Where a manual transcription is, as the Transcribe page shows it. */
export type ManualTranscriptionStage =
  | "preflighting"
  | "transcribing"
  | "queueing"
  | "complete"
  | "skipped"
  | "failed"
  | "cancelling"
  | "cancelled";
