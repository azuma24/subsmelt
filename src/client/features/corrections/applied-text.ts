import type { TFunction } from "../../i18n";
import type { QueueStartOutcome } from "../../types";
import type { ApplyReport } from "../../../shared/corrections";

const RETRANSLATE_TEXT = {
  started: "corrections.fix.retranslateStarted",
  joined: "corrections.fix.retranslateJoined",
  running: "corrections.fix.retranslateRunning",
  waiting: "corrections.fix.retranslateWaiting",
} as const satisfies Record<QueueStartOutcome, string>;

/** What the queue did with the translations an apply queued again; empty when it queued none. */
export function retranslatedText({ retranslated, outcome }: ApplyReport, t: TFunction): string {
  return outcome ? t(RETRANSLATE_TEXT[outcome], { count: retranslated }) : "";
}
