import { describe, expect, it } from "vitest";
import { ReplyBudget } from "../../src/quota/reply-quota";

const t0 = 1_700_000_000_000;

describe("ReplyBudget", () => {
  it("无入站记录 → proactive", () => {
    expect(new ReplyBudget().acquire(t0).mode).toBe("proactive");
  });

  it("新鲜入站 → passive", () => {
    const budget = new ReplyBudget();
    budget.observeInbound("openid-U", "msg-1", t0);
    expect(budget.acquire(t0)).toEqual({ mode: "passive", openid: "openid-U", msgId: "msg-1" });
  });

  it("同一 msgId 第 5 次被动后降级", () => {
    const budget = new ReplyBudget();
    budget.observeInbound("openid-U", "msg-x", t0);
    for (let i = 0; i < 4; i++) {
      const result = budget.acquire(t0);
      expect(result.mode).toBe("passive");
      budget.commitPassive(result.msgId!);
    }
    expect(budget.acquire(t0).mode).toBe("proactive");
  });

  it("msgId 超 5 分钟过期，5 分钟内仍可被动", () => {
    const budget = new ReplyBudget();
    budget.observeInbound("openid-U", "msg-stale", t0);
    expect(budget.acquire(t0 + 6 * 60_000).mode).toBe("proactive");
    expect(budget.acquire(t0 + 4 * 60_000).mode).toBe("passive");
  });

  it("新 msgId 独立额度", () => {
    const budget = new ReplyBudget();
    budget.observeInbound("openid-U", "msg-fresh-2", t0);
    const result = budget.acquire(t0);
    expect(result.mode).toBe("passive");
    expect(result.msgId).toBe("msg-fresh-2");
  });

  it("诊断快照：无目标/新建/记账/过期", () => {
    const budget = new ReplyBudget();
    expect(budget.snapshot(t0).hasTarget).toBe(false);

    budget.observeInbound("openid-U", "msg-snap", t0);
    const initial = budget.snapshot(t0);
    expect(initial.hasTarget).toBe(true);
    expect(initial.fresh).toBe(true);
    expect(initial.remaining).toBe(4);

    budget.commitPassive("msg-snap");
    const after = budget.snapshot(t0);
    expect(after.remaining).toBe(3);
    expect(after.totalReplies).toBe(1);
    expect(budget.snapshot(t0 + 6 * 60_000).fresh).toBe(false);
  });

  it("流式气泡计数按活动流目标归属，总数跨 msgId 累计", () => {
    const budget = new ReplyBudget();
    budget.observeInbound("openid-U", "msg-stream", t0);
    budget.noteStreamBubble("msg-stream");
    budget.noteStreamBubble("msg-stream");
    const current = budget.snapshot(t0);
    expect(current.streamBubbles).toBe(2);
    expect(current.streamMsgId).toBe("msg-stream");
    expect(current.streamBubblesTotal).toBe(2);

    budget.observeInbound("openid-U", "msg-next", t0);
    const next = budget.snapshot(t0);
    expect(next.streamBubbles).toBe(2);
    expect(next.streamMsgId).toBe("msg-stream");
    expect(next.streamBubblesTotal).toBe(2);
    expect(next.remaining).toBe(4);

    budget.noteStreamBubble("msg-next");
    const switched = budget.snapshot(t0);
    expect(switched.streamBubbles).toBe(1);
    expect(switched.streamMsgId).toBe("msg-next");
    expect(switched.streamBubblesTotal).toBe(3);
  });

  it("resetStreamTarget 清空活动流计数但保留总数", () => {
    const budget = new ReplyBudget();
    budget.observeInbound("openid-U", "msg-a", t0);
    budget.noteStreamBubble("msg-a");
    budget.resetStreamTarget();

    const snapshot = budget.snapshot(t0);
    expect(snapshot.streamMsgId).toBeNull();
    expect(snapshot.streamBubbles).toBe(0);
    expect(snapshot.streamBubblesTotal).toBe(1);
  });
});
