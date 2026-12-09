import type {
  ReplacedFile,
  TranscribeAgainOutcome,
  TranscribeAgainPlan,
  TranscribeAgainRequest,
} from "../../../shared/transcribe-again";

type TFunction = (key: string, opts?: Record<string, unknown>) => string;

export function initialTicks(plan: TranscribeAgainPlan): Set<string> {
  return new Set([plan.transcript, ...plan.translations].filter((file) => !file.editedSince).map((file) => file.path));
}

export function mustReplace(plan: TranscribeAgainPlan): ReplacedFile[] {
  const taken = plan.newName?.toLowerCase();
  return [plan.transcript, ...plan.translations.filter((file) => file.name.toLowerCase() === taken)];
}

export function confirmedList(
  plan: TranscribeAgainPlan,
  ticked: ReadonlySet<string>,
): TranscribeAgainRequest["confirmed"] {
  return [plan.transcript, ...plan.translations]
    .filter((file) => ticked.has(file.path))
    .map(({ path, stamp }) => ({ path, stamp }));
}

export function startBlocked(
  plan: TranscribeAgainPlan | undefined,
  ticked: ReadonlySet<string>,
  language: string,
): "language" | "plan" | "blocked" | "unconfirmed" | null {
  if (!plan) return "plan";
  if (plan.blocker) return "blocked";
  if (!language) return "language";
  if (mustReplace(plan).some((file) => !ticked.has(file.path))) return "unconfirmed";
  return null;
}

export function transcriptFate(plan: TranscribeAgainPlan, t: TFunction): string {
  if (plan.newName === plan.transcript.name) return t("library.again.transcriptOverwritten");
  if (plan.newName) return t("library.again.transcriptRemoved", { name: plan.newName });
  return t("library.again.transcriptAuto");
}

const isOutcome = (value: unknown): value is TranscribeAgainOutcome =>
  typeof (value as TranscribeAgainOutcome | null)?.from === "string" &&
  Array.isArray((value as TranscribeAgainOutcome).removed) &&
  Array.isArray((value as TranscribeAgainOutcome).kept);

export function againToast(
  type: string,
  data: Record<string, unknown>,
  t: TFunction,
): { message: string; tone: "success" | "error" | "info" } | null {
  if (type !== "transcription:work" || data.replacing !== true) return null;
  const name =
    String(data.input ?? "")
      .split(/[\\/]/)
      .pop() ?? "";
  if (data.status === "succeeded" && isOutcome(data.replaced)) {
    return { message: againDoneMessage(data.replaced, t), tone: "success" };
  }
  if (data.status === "failed") {
    return { message: t("library.again.failed", { name, error: String(data.error ?? "") }), tone: "error" };
  }
  if (data.status === "cancelled") return { message: t("library.again.stopped", { name }), tone: "info" };
  return null;
}

export function againDoneMessage(outcome: TranscribeAgainOutcome, t: TFunction): string {
  const parts = [
    outcome.from === outcome.to
      ? t("library.again.doneSame", { to: outcome.to })
      : t("library.again.doneReplaced", { from: outcome.from, to: outcome.to }),
  ];
  if (outcome.removed.length > 0) {
    parts.push(t("library.again.doneRemoved", { count: outcome.removed.length }));
  }
  if (outcome.kept.length > 0) parts.push(t("library.again.doneKept", { names: outcome.kept.join(", ") }));
  if (outcome.queued > 0) parts.push(t("library.again.doneQueued", { count: outcome.queued }));
  return parts.join(" ");
}
