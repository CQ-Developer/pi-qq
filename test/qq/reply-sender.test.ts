import { afterEach, describe, expect, it, vi } from "vitest";
import { chunkText, markdownToPlain, sendStreamReply, TEXT_CHUNK_LIMIT } from "../../src/qq/reply-sender";
import { log } from "../../src/infra/file-logger";
import { shortId } from "../../src/infra/short-id";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("markdownToPlain", () => {
  it("标题去 #", () => {
    expect(markdownToPlain("# 标题\n正文")).toBe("标题\n正文");
  });

  it("强调标记去除", () => {
    expect(markdownToPlain("**粗** 和 *斜* 与 __粗__")).toBe("粗 和 斜 与 粗");
  });

  it("行内代码去反引号", () => {
    expect(markdownToPlain("运行 `npm test` 看结果")).toBe("运行 npm test 看结果");
  });

  it("链接转 文字（url）", () => {
    expect(markdownToPlain("见 [文档](https://x.cn/a) 说明")).toBe("见 文档（https://x.cn/a） 说明");
  });

  it("文字与 url 相同只留 url", () => {
    expect(markdownToPlain("地址 [https://x.cn](https://x.cn)")).toBe("地址 https://x.cn");
  });

  it("图片保留 alt", () => {
    expect(markdownToPlain("![架构图](https://x.cn/i.png)")).toBe("架构图");
  });

  it("无序列表转 •、有序保留", () => {
    expect(markdownToPlain("- 项目一\n- 项目二\n1. 甲")).toBe("• 项目一\n• 项目二\n1. 甲");
  });

  it("引用去 >", () => {
    expect(markdownToPlain("> 引用内容")).toBe("引用内容");
  });

  it("表格逐行退化（分隔行丢弃）", () => {
    expect(markdownToPlain("| a | b |\n|---|---|\n| 1 | 2 |")).toBe("a | b\n1 | 2");
  });

  it("围栏内容原样保留", () => {
    expect(markdownToPlain("```\ncode **keep**\n```")).toBe("code **keep**");
  });

  it("水平线转空行", () => {
    expect(markdownToPlain("上文\n---\n下文")).toBe("上文\n\n下文");
  });

  it("删除线去除", () => {
    expect(markdownToPlain("~~删除~~")).toBe("删除");
  });

  it("下划线标识符不被误删", () => {
    expect(markdownToPlain("snake_case_word 保留")).toBe("snake_case_word 保留");
  });

  it("压缩多余空行", () => {
    expect(markdownToPlain("a\n\n\n\nb")).toBe("a\n\nb");
  });
});

describe("chunkText", () => {
  it("短文本不分块", () => {
    expect(chunkText("短文本")).toEqual(["短文本"]);
  });

  it("分块均不超限且无损拼接", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `第 ${i} 行内容 padding padding padding`).join("\n");
    const chunks = chunkText(lines, 200);
    expect(chunks.every((c) => c.length <= 200)).toBe(true);
    expect(chunks.join("")).toBe(lines);
  });

  it("无换行硬切仍无损", () => {
    const noNewline = "x".repeat(1000);
    const hardChunks = chunkText(noNewline, 300);
    expect(hardChunks.join("")).toBe(noNewline);
    expect(hardChunks.length).toBe(4);
  });

  it("does not split a surrogate pair at the chunk boundary", () => {
    const text = `${"a".repeat(299)}😀${"b".repeat(10)}`;
    const chunks = chunkText(text, 300);
    expect(chunks.join("")).toBe(text);
    expect(chunks.some((chunk) => chunk.includes("😀"))).toBe(true);
    for (const chunk of chunks) expect(chunk).not.toContain("\uFFFD");
  });

  it("等于上限时不分块", () => {
    expect(chunkText("a".repeat(TEXT_CHUNK_LIMIT)).length).toBe(1);
  });

  it("非法上限会回退到安全值", () => {
    expect(chunkText("abc", 0)).toEqual(["a", "b", "c"]);
    expect(chunkText("abc", Number.NaN)).toEqual(["abc"]);
  });
});

describe("sendStreamReply", () => {
  it("把完整文本作为新流式气泡发送并结束", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const bot = {
      messageApi: {
        async sendC2CStreamMessage(_creds: unknown, _openid: unknown, req: Record<string, unknown>) {
          calls.push(req);
          return { id: "stream-1" };
        },
      },
      getCredentials: () => ({}),
    };
    await sendStreamReply(bot as never, "final answer", { openid: "openid-u", msgId: "msg-last" });
    expect(calls.map((call) => call.content_raw as string).join("")).toBe("final answer");
    expect(calls.at(-1)?.input_state).toBe(10);
    expect(calls[0]?.msg_id).toBe("msg-last");
  });

  it("records the last reply under the outbound scope without content", async () => {
    const debug = vi.spyOn(log, "debug").mockImplementation(() => {});
    const bot = {
      messageApi: {
        async sendC2CStreamMessage() {
          return { id: "stream-1" };
        },
      },
      getCredentials: () => ({}),
    };

    await sendStreamReply(bot as never, "final answer", { openid: "openid-u", msgId: "msg-last" });

    expect(debug).toHaveBeenCalledWith("outbound", "stream timing", {
      phase: "last reply stream",
      msgId: shortId("msg-last"),
      textLength: "final answer".length,
    });
    expect(JSON.stringify(debug.mock.calls)).not.toContain("final answer");
  });
});
