import { beforeEach, describe, expect, it } from "vitest";
import { configureI18n } from "../../src/infra/i18n";
import { shortId } from "../../src/infra/short-id";
import type { BudgetSnapshot } from "../../src/quota/reply-quota";
import { formatBudgetStatus } from "../../src/quota/reply-quota-report";

beforeEach(() => configureI18n("en-us"));

const t0 = 1_700_000_000_000;

describe("formatBudgetStatus", () => {
  const snapshot: BudgetSnapshot = {
    hasTarget: true,
    fresh: true,
    ageMs: 12_000,
    limit: 4,
    ttlHours: 1,
    remaining: 3,
    totalReplies: 1,
    trackedMessages: 1,
    streamBubbles: 2,
    streamBubblesTotal: 5,
    streamMsgId: "msg-12345678",
  };
  const last = { openid: "openid-12345678", msgId: "msg-12345678", arrivedAt: t0 };

  it("有目标时展示普通/流式/估算剩余", () => {
    expect(formatBudgetStatus(snapshot, last, t0 + 12_000)).toEqual([
      "pi-qq passive reply budget",
      "Limit: 4/msg (1h)",
      "Last inbound: openid-1… / 5475424b, 12s ago",
      "Passive remaining (text replies only): 3",
      "Active stream: 5475424b / 2 bubbles",
      "Estimated remaining: 1 (diagnostic only)",
      "msgId window: valid",
      "Recorded: passive 1 / stream 5 / 1 msgId(s)",
    ]);
  });

  it("无目标时显示占位符", () => {
    const empty: BudgetSnapshot = {
      hasTarget: false,
      fresh: false,
      ageMs: null,
      limit: 4,
      ttlHours: 1,
      remaining: 0,
      totalReplies: 0,
      trackedMessages: 0,
      streamBubbles: 0,
      streamBubblesTotal: 0,
      streamMsgId: null,
    };
    expect(formatBudgetStatus(empty, undefined, t0)).toEqual([
      "pi-qq passive reply budget",
      "Limit: 4/msg (1h)",
      "Last inbound: none",
      "Passive remaining (text replies only): —",
      "Active stream: —",
      "Estimated remaining: — (diagnostic only)",
      "msgId window: —",
      "Recorded: passive 0 / stream 0 / 0 msgId(s)",
    ]);
  });

  it("无活动流时按最近入站计算估算剩余", () => {
    const idleSnapshot: BudgetSnapshot = {
      ...snapshot,
      streamMsgId: null,
      streamBubbles: 0,
    };

    expect(formatBudgetStatus(idleSnapshot, last, t0 + 12_000)).toEqual([
      "pi-qq passive reply budget",
      "Limit: 4/msg (1h)",
      "Last inbound: openid-1… / 5475424b, 12s ago",
      "Passive remaining (text replies only): 3",
      "Active stream: —",
      "Estimated remaining: 3 (diagnostic only)",
      "msgId window: valid",
      "Recorded: passive 1 / stream 5 / 1 msgId(s)",
    ]);
  });

  it("活动流与最近入站不同时不计算估算剩余", () => {
    const steerSnapshot: BudgetSnapshot = {
      ...snapshot,
      streamMsgId: "msg-stream",
      streamBubbles: 2,
    };
    const steerLast = { openid: "openid-12345678", msgId: "msg-next", arrivedAt: t0 };

    expect(formatBudgetStatus(steerSnapshot, steerLast, t0 + 12_000)).toEqual([
      "pi-qq passive reply budget",
      "Limit: 4/msg (1h)",
      `Last inbound: openid-1… / ${shortId("msg-next")}, 12s ago`,
      "Passive remaining (text replies only): 3",
      `Active stream: ${shortId("msg-stream")} / 2 bubbles`,
      "Estimated remaining: — (diagnostic only)",
      "msgId window: valid",
      "Recorded: passive 1 / stream 5 / 1 msgId(s)",
    ]);
  });
});
