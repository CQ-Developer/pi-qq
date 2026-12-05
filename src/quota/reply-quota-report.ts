import { t } from "../infra/i18n";
import { shortId } from "../infra/short-id";
import type { BudgetSnapshot } from "./reply-quota";

interface BudgetTarget {
  openid: string;
  msgId: string;
  arrivedAt: number;
}

function mask(value: string): string {
  return `${value.slice(0, 8)}…`;
}

export function formatBudgetStatus(
  snapshot: BudgetSnapshot,
  last: BudgetTarget | undefined,
  now = Date.now(),
): string[] {
  const ageSec = last ? Math.max(0, Math.floor((now - last.arrivedAt) / 1000)) : null;
  const sameTarget = last !== undefined && (snapshot.streamMsgId === null || snapshot.streamMsgId === last.msgId);
  const estimated = snapshot.hasTarget && sameTarget ? Math.max(0, snapshot.remaining - snapshot.streamBubbles) : null;

  const lastLine = last
    ? t("diagnostics.budget.lastInbound", {
        openid: mask(last.openid),
        msgId: shortId(last.msgId),
        age: ageSec ?? 0,
      })
    : t("diagnostics.budget.lastInboundNone");

  const remainingLine = snapshot.hasTarget
    ? t("diagnostics.budget.passiveRemaining", { remaining: snapshot.remaining })
    : t("diagnostics.budget.passiveRemainingNone");

  const estimatedLine =
    estimated === null
      ? t("diagnostics.budget.estimatedNone")
      : t("diagnostics.budget.estimated", { remaining: estimated });

  const streamLine = snapshot.streamMsgId
    ? t("diagnostics.budget.streamBubbles", {
        msgId: shortId(snapshot.streamMsgId),
        count: snapshot.streamBubbles,
      })
    : t("diagnostics.budget.streamBubblesNone");

  const windowLine = snapshot.hasTarget
    ? t("diagnostics.budget.window", {
        window: snapshot.fresh ? t("diagnostics.budget.valid") : t("diagnostics.budget.expired"),
      })
    : t("diagnostics.budget.windowNone");

  return [
    t("diagnostics.budget.title"),
    t("diagnostics.budget.limit", { limit: snapshot.limit, hours: snapshot.ttlHours }),
    lastLine,
    remainingLine,
    streamLine,
    estimatedLine,
    windowLine,
    t("diagnostics.budget.recorded", {
      passive: snapshot.totalReplies,
      stream: snapshot.streamBubblesTotal,
      tracked: snapshot.trackedMessages,
    }),
  ];
}
