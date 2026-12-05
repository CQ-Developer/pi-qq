import { StreamContentType, StreamInputState } from "@tencent-connect/qqbot-nodejs/protocol";
import { allocateMsgSeq } from "./msg-seq";
import { shortId } from "../infra/short-id";
import type {
  Credentials,
  MessageApi,
  MessageResponse,
  StreamMessageRequest,
} from "@tencent-connect/qqbot-nodejs/protocol";

const MIN_INTERVAL_MS = 300;
const RATE_LIMIT_BASE_MS = 1000;
const MAX_RETRIES = 3;
const SLOW_FRAME_MS = 1000;
// QQ rejects oversized markdown shards with 40034017. The platform appears to
// split frames larger than roughly 4k and then requires every shard to end at
// a newline; 3500 bytes leaves room for that limit and for multi-byte text.
export const MAX_FRAME_BYTES = 3500;
// Rotate before the platform's ~600 s stream lifetime is exhausted.
export const MAX_STREAM_AGE_MS = 570_000;

export interface AppendStreamCheckpoint {
  msgSeq?: number;
  index: number;
  streamMsgId?: string;
  buffer?: string;
}

export interface AppendStreamFrameInfo {
  index: number;
  state: "generating" | "done";
  msgSeq: number | null;
  streamMsgId?: string;
  bufferLength: number;
}

interface AppendStreamOptions {
  throttleMs?: number;
  retryBaseMs?: number;
  maxAgeMs?: number;
  resume?: AppendStreamCheckpoint;
  onError?: (err: Error) => void;
  onDebug?: (message: string) => void;
  onFrameError?: (err: unknown, info: AppendStreamFrameInfo) => void;
  onAge?: () => void;
}

export class AppendStream {
  private index = 0;
  private msgSeq: number | null = null;
  private streamMsgId: string | undefined;
  private doneSent = false;
  private buffer = "";
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private ageTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing = false;
  private lastFlushAt = 0;

  constructor(
    private readonly api: MessageApi,
    private readonly creds: Credentials,
    private readonly openid: string,
    private readonly msgId: string,
    private readonly opts: AppendStreamOptions = {},
  ) {
    const resume = this.opts.resume;
    if (resume) {
      if (resume.msgSeq !== undefined) this.msgSeq = resume.msgSeq;
      this.index = resume.index;
      this.streamMsgId = resume.streamMsgId;
      this.buffer = resume.buffer ?? "";
      if (this.streamMsgId) this.startAgeTimer();
    }
  }

  checkpoint(): AppendStreamCheckpoint | null {
    if (this.msgSeq === null) return null;
    return {
      msgSeq: this.msgSeq,
      index: this.index,
      streamMsgId: this.streamMsgId,
      ...(this.buffer ? { buffer: this.buffer } : {}),
    };
  }

  async flush(): Promise<void> {
    if (this.doneSent) return;
    this.clearFlushTimer();
    while (this.flushing) {
      await new Promise((r) => setTimeout(r, 20));
    }
    if (this.doneSent) return;
    while (this.buffer) {
      await this.doFlush("generating");
      this.clearFlushTimer();
      if (this.buffer) await this.waitForThrottle();
    }
  }

  private throttleMs(): number {
    return Math.max(this.opts.throttleMs ?? 500, MIN_INTERVAL_MS);
  }

  async append(delta: string): Promise<void> {
    if (this.doneSent || !delta) return;
    this.buffer += delta;
    if (this.flushing) return;
    const elapsed = Date.now() - this.lastFlushAt;
    const throttle = this.throttleMs();
    if (elapsed >= throttle) {
      await this.doFlush("generating");
      return;
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.doFlush("generating").catch((err) => this.opts.onError?.(err as Error));
      }, throttle - elapsed);
    }
  }

  async done(): Promise<void> {
    if (this.doneSent) return;
    this.clearFlushTimer();
    this.clearAgeTimer();
    while (this.flushing) {
      await new Promise((r) => setTimeout(r, 20));
    }
    if (this.doneSent) return;
    while (this.buffer) {
      await this.doFlush("generating");
      this.clearFlushTimer();
      if (this.buffer) await this.waitForThrottle();
    }
    await this.doFlush("done");
    this.doneSent = true;
  }

  dispose(): void {
    this.clearFlushTimer();
    this.clearAgeTimer();
    this.doneSent = true;
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private startAgeTimer(): void {
    if (this.ageTimer || this.doneSent || !this.opts.onAge) return;
    const delay = Math.max(1, this.opts.maxAgeMs ?? MAX_STREAM_AGE_MS);
    this.ageTimer = setTimeout(() => {
      this.ageTimer = null;
      if (this.doneSent) return;
      this.opts.onAge?.();
    }, delay);
  }

  private clearAgeTimer(): void {
    if (this.ageTimer) {
      clearTimeout(this.ageTimer);
      this.ageTimer = null;
    }
  }

  private async waitForThrottle(): Promise<void> {
    const waitMs = this.throttleMs() - (Date.now() - this.lastFlushAt);
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
  }

  private takeFrame(): { text: string; consumed: number } {
    const buffer = this.buffer;
    if (!buffer) return { text: "", consumed: 0 };
    if (Buffer.byteLength(buffer, "utf8") <= MAX_FRAME_BYTES) {
      return { text: buffer, consumed: buffer.length };
    }

    let bytes = 0;
    let consumed = 0;
    let lastNewline = -1;
    // Reserve one byte for the newline added when no line break is in range.
    const scanLimit = MAX_FRAME_BYTES - 1;
    for (const char of buffer) {
      const size = Buffer.byteLength(char, "utf8");
      if (bytes + size > scanLimit) break;
      bytes += size;
      consumed += char.length;
      if (char === "\n") lastNewline = consumed;
    }

    if (lastNewline > 0) {
      return { text: buffer.slice(0, lastNewline), consumed: lastNewline };
    }

    // A single line longer than the platform shard limit: hard-cut on a code
    // point boundary and terminate the shard with a newline. This is the only
    // way to satisfy the API without dropping content.
    if (consumed === 0) {
      const first = buffer.codePointAt(0) ?? 0;
      const char = String.fromCodePoint(first);
      return { text: `${char}\n`, consumed: char.length };
    }
    return { text: `${buffer.slice(0, consumed)}\n`, consumed };
  }

  private async doFlush(state: "generating" | "done"): Promise<void> {
    if (this.flushing) return;
    this.clearFlushTimer();
    const frame = state === "done" ? { text: "", consumed: 0 } : this.takeFrame();
    const content = frame.text;
    if (!content && state === "generating") return;
    const frameStartedAt = Date.now();
    this.flushing = true;
    let failed = false;
    try {
      if (this.msgSeq === null) this.msgSeq = allocateMsgSeq(this.msgId);
      const index = this.index++;
      const req = {
        input_mode: "append",
        input_state: state === "done" ? StreamInputState.DONE : StreamInputState.GENERATING,
        content_type: StreamContentType.MARKDOWN,
        content_raw: content,
        event_id: this.msgId,
        msg_id: this.msgId,
        msg_seq: this.msgSeq,
        index,
        ...(this.streamMsgId ? { stream_msg_id: this.streamMsgId } : {}),
      } as unknown as StreamMessageRequest;
      const resp = await this.sendWithRetry(req, state);
      if (resp?.id && !this.streamMsgId) this.streamMsgId = resp.id;
      if (state === "generating") this.buffer = this.buffer.slice(frame.consumed);
      this.lastFlushAt = Date.now();
      if (state === "generating") this.startAgeTimer();
      const elapsedMs = this.lastFlushAt - frameStartedAt;
      const remaining = this.buffer.length;
      if (elapsedMs >= SLOW_FRAME_MS) {
        this.opts.onDebug?.(
          `flush: slow state=${state}, elapsed=${elapsedMs}, content=${content.length}, index=${index}, msgSeq=${this.msgSeq ?? "none"}, streamMsgId=${shortId(this.streamMsgId)}, remaining=${remaining}`,
        );
      } else if (remaining > 0) {
        this.opts.onDebug?.(
          `flush: partial state=${state}, index=${index}, msgSeq=${this.msgSeq ?? "none"}, streamMsgId=${shortId(this.streamMsgId)}, remaining=${remaining}`,
        );
      }
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      this.flushing = false;
      if (!failed && state === "generating" && this.buffer && !this.doneSent && !this.flushTimer) {
        this.flushTimer = setTimeout(() => {
          this.flushTimer = null;
          void this.doFlush("generating").catch((err) => this.opts.onError?.(err as Error));
        }, this.throttleMs());
      }
    }
  }

  private async sendWithRetry(
    req: StreamMessageRequest,
    state: "generating" | "done",
  ): Promise<MessageResponse | undefined> {
    const base = this.opts.retryBaseMs ?? RATE_LIMIT_BASE_MS;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.api.sendC2CStreamMessage(this.creds, this.openid, req);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (attempt >= MAX_RETRIES || !this.isRateLimitError(err)) {
          this.opts.onFrameError?.(err, {
            index: req.index,
            state,
            msgSeq: this.msgSeq,
            ...(this.streamMsgId ? { streamMsgId: this.streamMsgId } : {}),
            bufferLength: this.buffer.length,
          });
          this.opts.onDebug?.(`frame index=${req.index} failed after ${attempt + 1} attempt(s): ${reason}`);
          throw err;
        }
        const delay = base * 2 ** attempt;
        this.opts.onDebug?.(
          `frame index=${req.index} rate limited (attempt ${attempt + 1}), retry in ${delay}ms: ${reason}`,
        );
        await new Promise((r) => setTimeout(r, delay));
        req.index = this.index++;
      }
    }
  }

  private isRateLimitError(err: unknown): boolean {
    const e = err as {
      status?: number;
      httpStatus?: number;
      code?: number;
      err_code?: number;
      bizCode?: number;
      message?: string;
    };
    return (
      e?.status === 429 ||
      e?.httpStatus === 429 ||
      e?.code === 429 ||
      e?.code === 50002 ||
      e?.err_code === 50002 ||
      e?.bizCode === 50002 ||
      /429|50002/.test(String(e?.message ?? ""))
    );
  }
}
