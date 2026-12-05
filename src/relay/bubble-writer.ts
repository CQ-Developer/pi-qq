import type { QQBot } from "@tencent-connect/qqbot-nodejs";
import { AppendStream, type AppendStreamCheckpoint } from "./stream-session";
import type { ReplyBudget } from "../quota/reply-quota";
import { isLogEnabled, log } from "../infra/file-logger";
import {
  formatSkillBlock,
  formatToolLine,
  formatToolResult,
  resultLanguage,
  thinkingHeader,
} from "./stream-block-format";
import { t } from "../infra/i18n";
import { shortId } from "../infra/short-id";

type BlockKind = "none" | "thinking" | "tool" | "text";
type RotateReason = "restart" | "thinking" | "text" | "tool" | "skill" | "split" | "age";

const MAX_RESUME_ATTEMPTS = 2;
const MAX_BUBBLE_CHARS = 12_000;

function isDuplicateMsgSeqError(err: unknown): boolean {
  const e = err as { code?: number; err_code?: number; bizCode?: number; message?: string };
  return (
    e?.code === 40054005 ||
    e?.err_code === 40054005 ||
    e?.bizCode === 40054005 ||
    /40054005|消息被去重|msgseq/i.test(String(e?.message ?? ""))
  );
}

function errorCode(err: unknown): number | undefined {
  const e = err as { code?: number; err_code?: number; bizCode?: number };
  return e?.code ?? e?.err_code ?? e?.bizCode;
}

function isExpiredStreamError(err: unknown): boolean {
  return errorCode(err) === 40034020 || /40034020|超过时间限制|time limit/i.test(String((err as Error)?.message ?? ""));
}

function isEndedStreamError(err: unknown): boolean {
  return (
    errorCode(err) === 40034019 ||
    /40034019|流式引导已经结束|stream guidance.*ended/i.test(String((err as Error)?.message ?? ""))
  );
}

export interface RepushTool {
  name: string;
  args?: unknown;
  skillName?: string;
  result?: { isError: boolean; result?: unknown };
}

export type RepushBlock =
  { kind: "thinking"; text: string } | { kind: "tool"; tool: RepushTool } | { kind: "text"; text: string };

interface BubbleWriterDeps {
  bot: () => QQBot | undefined;
  budget: ReplyBudget;
  openid: string;
  msgId?: string;
  startedAt: number;
  maxStreamAgeMs?: number;
  onWarn: (msg: string) => void;
}

export class BubbleWriter {
  private cur: AppendStream | null = null;
  private pendingResume?: AppendStreamCheckpoint;
  private streamDead = false;
  private resumeAttempts = 0;
  private pushedAny = false;
  private bubbleChars = 0;
  private lastFrameAt = 0;
  private fenceOpen = false;
  private fenceLen = 0;
  private fenceQuoted = false;
  private lastChar = "";
  private lastKind: BlockKind = "none";
  private blockClosed = false;
  private thinkingAtLineStart = true;
  private toolOpen = false;
  private ageSplitTool = false;
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;
  private terminalCode?: number;
  private lastErrorCode?: number;

  constructor(private readonly deps: BubbleWriterDeps) {}

  get hasPushed(): boolean {
    return this.pushedAny;
  }

  get dead(): boolean {
    return this.streamDead;
  }

  get deadCode(): number | undefined {
    return this.terminalCode;
  }

  get hasActiveStream(): boolean {
    return Boolean(this.cur) && !this.streamDead && !this.disposed;
  }

  stats(now = Date.now()): {
    dead: boolean;
    disposed: boolean;
    hasStream: boolean;
    hasPendingResume: boolean;
    resumeAttempts: number;
    bubbleChars: number;
    hasPushed: boolean;
    lastKind: string;
    toolOpen: boolean;
    lastFrameAgeMs: number | null;
  } {
    return {
      dead: this.streamDead,
      disposed: this.disposed,
      hasStream: Boolean(this.cur),
      hasPendingResume: Boolean(this.pendingResume),
      resumeAttempts: this.resumeAttempts,
      bubbleChars: this.bubbleChars,
      hasPushed: this.pushedAny,
      lastKind: this.lastKind,
      toolOpen: this.toolOpen,
      lastFrameAgeMs: this.lastFrameAt ? now - this.lastFrameAt : null,
    };
  }

  closeBlock(): void {
    this.blockClosed = true;
  }

  pushThinking(delta: string): void {
    if (this.streamDead || this.disposed) return;
    this.ageSplitTool = false;
    const newBubble = this.startsNewBlock("thinking");
    const prefix = this.beginBlock("thinking", newBubble);
    this.thinkingAtLineStart = delta.endsWith("\n");
    this.push(`${prefix}${delta}`, {
      blockBoundary: prefix.length > 0 || newBubble,
      newBubble,
      reason: "thinking",
      thinking: true,
    });
  }

  pushText(text: string): void {
    if (this.streamDead || this.disposed) return;
    this.ageSplitTool = false;
    const newBubble = this.startsNewBlock("text");
    const prefix = this.beginBlock("text", newBubble);
    this.push(`${prefix}${text}`, { blockBoundary: prefix.length > 0 || newBubble, newBubble, reason: "text" });
  }

  pushTool(name: string, args: unknown): void {
    if (this.streamDead || this.disposed) return;
    this.ageSplitTool = false;
    this.toolOpen = true;
    const newBubble = this.lastKind !== "none";
    const prefix = this.beginBlock("tool", newBubble);
    if (isLogEnabled("debug")) {
      log.debug("stream", "stream timing", {
        phase: "tool queued",
        msgId: this.logMsgId(),
        tool: name,
        at: Date.now(),
        stats: this.stats(),
        budget: this.deps.budget.snapshot(),
      });
    }
    this.push(`${prefix}${formatToolLine(name, args)}\n\n`, {
      blockBoundary: prefix.length > 0 || newBubble,
      newBubble,
      reason: "tool",
      trace: "tool",
    });
  }

  pushSkill(name: string): void {
    if (this.streamDead || this.disposed) return;
    this.ageSplitTool = false;
    this.toolOpen = false;
    const newBubble = true;
    const prefix = this.beginBlock("tool", newBubble);
    this.push(`${prefix}${formatSkillBlock(name)}`, {
      blockBoundary: prefix.length > 0 || newBubble,
      newBubble,
      reason: "skill",
      trace: "skill",
    });
  }

  pushToolResult(result: unknown, isError: boolean, toolName?: string, args?: unknown): void {
    if (this.streamDead || this.disposed) return;
    const followUpHeader = this.ageSplitTool && toolName ? `${formatToolLine(toolName, args)}\n\n` : "";
    this.ageSplitTool = false;
    const prefix = this.beginBlock("tool");
    const language = toolName ? resultLanguage(toolName, args, isError) : "text";
    this.push(`${prefix}${followUpHeader}${formatToolResult(result, isError, language)}`, {
      blockBoundary: prefix.length > 0,
      endTool: true,
    });
  }

  restartSnapshot(blocks: RepushBlock[], target?: { openid: string; msgId: string }): void {
    if (this.disposed || blocks.length === 0) return;
    void this.enqueue(async () => {
      if (this.disposed) return;
      if (this.fenceOpen) await this.closeOpenFence();
      if (this.cur) await this.rotateStream("restart");

      if (target) {
        this.deps.openid = target.openid;
        this.deps.msgId = target.msgId;
      }
      this.resetForRestart();
      for (const block of blocks) {
        if (block.kind === "thinking") {
          this.pushThinking(block.text);
        } else if (block.kind === "text") {
          this.pushText(block.text);
        } else if (block.tool.skillName) {
          this.pushSkill(block.tool.skillName);
        } else {
          this.pushTool(block.tool.name, block.tool.args);
          if (block.tool.result) {
            this.pushToolResult(block.tool.result.result, block.tool.result.isError, block.tool.name, block.tool.args);
          }
        }
      }
    });
  }

  async whenIdle(): Promise<void> {
    await this.drainQueue();
  }

  private resetForRestart(): void {
    this.cur?.dispose();
    this.cur = null;
    this.streamDead = false;
    this.pendingResume = undefined;
    this.resumeAttempts = 0;
    this.terminalCode = undefined;
    this.lastErrorCode = undefined;
    this.lastKind = "none";
    this.blockClosed = false;
    this.toolOpen = false;
    this.ageSplitTool = false;
    this.fenceOpen = false;
    this.fenceLen = 0;
    this.fenceQuoted = false;
    this.lastChar = "";
    this.thinkingAtLineStart = true;
    this.bubbleChars = 0;
  }

  async flush(): Promise<boolean> {
    await this.drainQueue();
    if (this.streamDead || this.disposed) return false;
    if (!this.cur && !this.pendingResume) return true;
    for (let attempt = 0; attempt <= MAX_RESUME_ATTEMPTS; attempt++) {
      const stream = this.ensureStream();
      if (!stream) return false;
      try {
        await stream.flush();
        await this.queue;
        if (this.streamDead) return false;
        if (this.cur !== stream) continue;
        this.lastErrorCode = undefined;
        return true;
      } catch (err) {
        this.handleStreamError(err as Error);
        if (this.streamDead) return false;
      }
    }
    this.killStream("resume attempts exhausted", this.lastErrorCode);
    return false;
  }

  async done(): Promise<boolean> {
    if (this.disposed || this.streamDead) return false;
    if (!this.cur) return true;
    try {
      await this.cur.done();
      return true;
    } catch (err) {
      log.warn("stream", "DONE failed", { msgId: this.logMsgId(), err });
      return false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.ageSplitTool = false;
    this.cur?.dispose();
    this.cur = null;
  }

  private logMsgId(): string {
    return shortId(this.deps.msgId);
  }

  private beginBlock(kind: BlockKind, newBubble = false): string {
    if (newBubble) {
      this.lastKind = kind;
      this.blockClosed = false;
      if (kind === "thinking") this.thinkingAtLineStart = true;
      return "";
    }
    if (this.lastKind === kind) return "";
    let prefix = "";
    if (this.lastKind !== "none") {
      if (this.lastKind === "thinking" && !this.thinkingAtLineStart) prefix += "\n";
      prefix += this.lastKind === "text" ? "\n\n" : "\n";
    }
    this.lastKind = kind;
    this.blockClosed = false;
    if (kind === "thinking") this.thinkingAtLineStart = true;
    return prefix;
  }

  private startsNewBlock(kind: BlockKind): boolean {
    return this.blockClosed || (this.lastKind !== "none" && this.lastKind !== kind);
  }

  private async closeOpenFence(): Promise<boolean> {
    if (!this.fenceOpen) return true;
    const stream = this.ensureStream();
    if (!stream) return false;
    const ticks = "`".repeat(this.fenceLen);
    const closing = `\n${this.fenceQuoted ? "> " : ""}${ticks}\n`;
    try {
      await stream.append(closing);
      this.bubbleChars += closing.length;
      this.lastChar = "\n";
      this.fenceOpen = false;
      this.fenceLen = 0;
      this.fenceQuoted = false;
      return true;
    } catch (err) {
      if (this.cur === stream) this.handleStreamError(err as Error);
      return false;
    }
  }

  private push(
    text: string,
    options: {
      blockBoundary?: boolean;
      endTool?: boolean;
      newBubble?: boolean;
      reason?: RotateReason;
      thinking?: boolean;
      trace?: string;
    } = {},
  ): void {
    const { blockBoundary = false, endTool = false, newBubble = false, reason, thinking = false, trace } = options;
    if (!text || this.streamDead || this.disposed) return;
    const queuedAt = trace ? Date.now() : 0;
    void this.enqueue(async () => {
      if (this.streamDead || this.disposed) return;
      if (trace && isLogEnabled("debug")) {
        const now = Date.now();
        log.debug("stream", "stream timing", {
          phase: "append start",
          trace,
          msgId: this.logMsgId(),
          waitedMs: now - queuedAt,
          stats: this.stats(now),
        });
      }
      if (blockBoundary && !(await this.closeOpenFence())) return;
      if (newBubble && this.cur && this.bubbleChars > 0 && !this.pendingResume) {
        await this.rotateStream(reason ?? "text");
        if (this.streamDead || this.disposed) return;
      }
      const cut = this.splitPoint(text, newBubble);
      if (cut >= 0) {
        await this.appendChunk(text.slice(0, cut + 1), { thinking, endTool, trace, queuedAt });
        if (this.streamDead || this.disposed) return;
        await this.rotateStream("split");
        if (this.streamDead || this.disposed) return;
        await this.appendChunk(text.slice(cut + 1), { thinking, endTool, trace, queuedAt });
        return;
      }
      await this.appendChunk(text, { thinking, endTool, trace, queuedAt });
    });
  }

  private splitPoint(text: string, newBubble: boolean): number {
    if (newBubble) return -1;
    if (!this.cur) return -1;
    if (this.pendingResume) return -1;
    if (this.fenceOpen) return -1;
    if (this.toolOpen) return -1;
    if (this.bubbleChars < MAX_BUBBLE_CHARS) return -1;
    return text.indexOf("\n");
  }

  private async appendChunk(
    text: string,
    opts: { thinking?: boolean; endTool?: boolean; trace?: string; queuedAt?: number },
  ): Promise<void> {
    if (!text || this.streamDead || this.disposed) return;
    const stream = this.ensureStream();
    if (!stream) return;
    this.pushedAny = true;
    const outgoing = opts.thinking && (!this.cur || this.bubbleChars === 0) ? `${thinkingHeader()}${text}` : text;
    try {
      await stream.append(outgoing);
      this.lastErrorCode = undefined;
      this.bubbleChars += outgoing.length;
      this.lastFrameAt = Date.now();
      this.trackFences(outgoing);
      this.lastChar = outgoing.slice(-1);
      if (opts.endTool) this.toolOpen = false;
      if (opts.trace && isLogEnabled("debug")) {
        log.debug("stream", "stream timing", {
          phase: "append done",
          trace: opts.trace,
          msgId: this.logMsgId(),
          totalMs: Date.now() - (opts.queuedAt ?? 0),
          stats: this.stats(),
        });
      }
    } catch (err) {
      if (this.cur === stream) this.handleStreamError(err as Error);
    }
  }

  private trackFences(text: string): void {
    const previousChar = this.lastChar;
    for (const match of text.matchAll(/(?:^|\n)[ \t>]*(`{3,})/g)) {
      if (match.index === 0 && previousChar && previousChar !== "\n") continue;
      const fenceLen = match[1].length;
      const lineEnd = text.indexOf("\n", match.index + match[0].length);
      const restOfLine = text.slice(match.index + match[0].length, lineEnd < 0 ? undefined : lineEnd);
      if (restOfLine.includes("`".repeat(fenceLen))) continue;
      if (!this.fenceOpen) {
        this.fenceOpen = true;
        this.fenceLen = fenceLen;
        this.fenceQuoted = match[0].includes(">");
      } else if (fenceLen >= this.fenceLen) {
        this.fenceOpen = false;
        this.fenceLen = 0;
        this.fenceQuoted = false;
      }
    }
  }

  private async rotateStream(reason: RotateReason): Promise<void> {
    const stream = this.cur;
    if (!stream) return;
    const bubbleChars = this.bubbleChars;
    const lastKind = this.lastKind;
    const endedWithNewline = this.lastChar === "\n";
    try {
      if (this.lastChar && this.lastChar !== "\n") {
        await stream.append("\n");
        this.bubbleChars += 1;
        this.lastChar = "\n";
        this.thinkingAtLineStart = true;
      }
      await stream.flush();
      await stream.done();
    } catch (err) {
      log.warn("stream", "bubble split failed", { msgId: this.logMsgId(), err });
      if (this.cur === stream) this.handleStreamError(err as Error);
      return;
    }
    stream.dispose();
    if (this.cur === stream) this.cur = null;
    this.bubbleChars = 0;
    this.fenceOpen = false;
    this.fenceLen = 0;
    this.fenceQuoted = false;
    this.lastChar = "";
    this.thinkingAtLineStart = true;
    if (isLogEnabled("debug")) {
      log.debug("stream", "bubble split", {
        msgId: this.logMsgId(),
        reason,
        elapsedMs: Date.now() - this.deps.startedAt,
        bubbleChars,
        lastKind,
        endedWithNewline,
        hasPushed: this.pushedAny,
      });
    }
  }

  private drainQueue(): Promise<void> {
    return (async () => {
      for (;;) {
        const current = this.queue;
        await current;
        if (current === this.queue) return;
      }
    })();
  }

  private enqueue(op: () => Promise<void>): Promise<void> {
    const next = this.queue.then(op, op);
    this.queue = next.catch(() => {});
    return next;
  }

  private ensureStream(): AppendStream | null {
    if (this.streamDead || this.disposed) return null;
    if (this.cur) return this.cur;
    const bot = this.deps.bot();
    if (!bot || !this.deps.msgId) return null;
    const resume = this.pendingResume;
    this.pendingResume = undefined;
    const fresh = !resume || (resume.msgSeq === undefined && !resume.streamMsgId);
    const holder: { stream?: AppendStream } = {};
    const stream = new AppendStream(bot.messageApi, bot.getCredentials(), this.deps.openid, this.deps.msgId, {
      resume,
      maxAgeMs: this.deps.maxStreamAgeMs,
      onAge: () => {
        const aged = holder.stream;
        if (!aged) return;
        void this.enqueue(async () => {
          if (this.disposed || this.streamDead || this.cur !== aged) return;
          if (this.toolOpen) this.ageSplitTool = true;
          await this.rotateStream("age");
        });
      },
      onError: (err) => {
        void this.enqueue(async () => {
          if (this.disposed || this.cur !== holder.stream) return;
          this.handleStreamError(err);
        });
      },
      onFrameError: (err, info) => {
        if (!isLogEnabled("debug")) return;
        const e = err as { name?: string; message?: string; httpStatus?: number; bizCode?: number; path?: string };
        log.debug("stream", "stream error", {
          phase: "frame failed",
          msgId: this.logMsgId(),
          ...info,
          errorName: e?.name ?? null,
          errorMessage: e?.message ?? String(err),
          httpStatus: e?.httpStatus ?? null,
          bizCode: e?.bizCode ?? null,
          path: e?.path ?? null,
          stats: this.stats(),
          budget: this.deps.budget.snapshot(),
        });
      },
      onDebug: (message) => log.debug("stream", message, { msgId: this.logMsgId() }),
    });
    holder.stream = stream;
    this.cur = stream;
    if (fresh) this.deps.budget.noteStreamBubble(this.deps.msgId);
    if (isLogEnabled("debug")) {
      log.debug("stream", "stream timing", {
        phase: "stream open",
        msgId: this.logMsgId(),
        resumed: Boolean(resume),
        resume: resume
          ? {
              index: resume.index,
              hasStreamMsgId: Boolean(resume.streamMsgId),
              bufferLength: resume.buffer?.length ?? 0,
            }
          : null,
        stats: this.stats(),
        budget: this.deps.budget.snapshot(),
      });
    }
    return stream;
  }

  private handleStreamError(err: Error): void {
    if (this.streamDead) return;
    const stream = this.cur;
    const checkpoint = stream?.checkpoint() ?? null;
    stream?.dispose();
    this.cur = null;
    const code = errorCode(err);
    const resetSeq = isDuplicateMsgSeqError(err);
    const expired = isExpiredStreamError(err);
    const ended = isEndedStreamError(err);
    this.lastErrorCode = code;
    log.warn("stream", "stream error", {
      msgId: this.logMsgId(),
      elapsedMs: Date.now() - this.deps.startedAt,
      resetSeq,
      expired,
      ended,
      checkpoint: checkpoint
        ? {
            index: checkpoint.index,
            hasStreamMsgId: Boolean(checkpoint.streamMsgId),
            bufferLength: checkpoint.buffer?.length ?? 0,
          }
        : null,
      stats: this.stats(),
      budget: this.deps.budget.snapshot(),
      err,
    });
    if (checkpoint && this.resumeAttempts < MAX_RESUME_ATTEMPTS) {
      this.resumeAttempts += 1;
      this.pendingResume =
        resetSeq || expired || ended
          ? {
              index: 0,
              ...(checkpoint.buffer ? { buffer: checkpoint.buffer } : {}),
            }
          : checkpoint;
      return;
    }
    this.killStream(err.message, code);
  }

  private killStream(reason: string, code = this.lastErrorCode): void {
    if (this.streamDead) return;
    this.streamDead = true;
    this.terminalCode = code;
    this.pendingResume = undefined;
    this.cur?.dispose();
    this.cur = null;
    log.warn("stream", "stream unavailable", {
      msgId: this.logMsgId(),
      reason,
      code: code ?? null,
      stats: this.stats(),
      budget: this.deps.budget.snapshot(),
    });
    this.deps.onWarn(t("stream.unavailable", { reason }));
  }
}
