import { describe, expect, it } from "vitest";
import { formatBytes, formatTokenCount, truncateDisplayText } from "../../src/infra/display-format";

describe("formatTokenCount", () => {
  it("小于 1k", () => {
    expect(formatTokenCount(999)).toBe("999");
  });

  it("整千省略 .0", () => {
    expect(formatTokenCount(1000)).toBe("1k");
  });

  it("一位小数", () => {
    expect(formatTokenCount(12_345)).toBe("12.3k");
  });

  it("200k", () => {
    expect(formatTokenCount(200_000)).toBe("200k");
  });
});

describe("formatBytes", () => {
  it("MB 格式", () => {
    expect(formatBytes(10 * 1024 * 1024)).toBe("10.0MB");
  });
});

describe("truncateDisplayText", () => {
  it("keeps short text unchanged", () => {
    expect(truncateDisplayText("short", 10)).toBe("short");
  });

  it("truncates ASCII and appends an ellipsis", () => {
    expect(truncateDisplayText("abcdef", 3)).toBe("abc…");
  });

  it("handles CJK characters", () => {
    expect(truncateDisplayText("你好世界", 2)).toBe("你好…");
  });

  it("does not split surrogate pairs", () => {
    expect(truncateDisplayText("😀😀", 1)).toBe("😀…");
  });

  it("returns empty text for a non-positive limit", () => {
    expect(truncateDisplayText("abc", 0)).toBe("");
  });
});
