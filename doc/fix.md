# pi-qq 流式可观测性与诊断修正计划

> 状态：F1–F5 探针验证完成；40054005 根因待定；2.1.1 已发布；F4 待发 2.2.0
> 依据：2026-12-02–04 运行日志（32,551 行 / 7.7 MiB，16 个 QQ run，4.70 小时活跃）
> 日期：2026-12-05

## 进度清单

> 图例：✅ 已完成 · ⏳ 待执行/待验证 · ⬜ 未实施/未开始

| 阶段                    | 状态          | 说明                                                                   |
| ----------------------- | ------------- | ---------------------------------------------------------------------- |
| F1 空闲 `/last` 日志    | ✅ 已完成     | `sendStreamReply()` 改为 `outbound` scope，含测试                      |
| F2 模型错误截断         | ✅ 已完成     | 500 码点截断，记录原始长度，含测试                                     |
| F3 `streamBubbles` 诊断 | ✅ 已完成     | 活动流目标与最近入站分离，含测试                                       |
| 文档与 CI               | ✅ 已完成     | `doc/todo.md`、`CHANGELOG.md`、lint/typecheck/test/format/pack         |
| 真实 QQ 验证            | ✅ 通过       | F1/F3、F4 真实验证通过；F2 由单测覆盖，未跑真实长错误探针              |
| F4 主动 rotate          | ✅ 已完成     | 570s 自动 rotate；工具结果重发 header；单测 + 真实 QQ 通过             |
| F5 `msg_seq` 探针       | ✅ 恢复已验证 | 真实 40054005 → 新流 seq=2/index=0 → DONE；根因仍未定位                |
| 交付记录/发布           | ✅ 已完成     | `delivery.2.1.1.md` 已发布；`v2.1.1` tag、npm、GitHub Release 均已创建 |

## 1. 背景与判断

本次日志验证了核心送达链路，未发现新的送达缺陷：

- 16/16 run `delivered=true`
- 2 次真实 `40034020` 均恢复并送达
- 4 次 run 内网关重连（1.5–2.3 秒）无流错误、无送达损失
- 0 次 `429/50002`，0 次 `40054005`
- 0 次 `stream unavailable`、`DONE failed`、`bubble split failed`、`message handler rejected`

需要处理的是可观测性、UX 和诊断准确性问题：

| 现象                          | 证据                                                                              | 影响                                  |
| ----------------------------- | --------------------------------------------------------------------------------- | ------------------------------------- |
| 空闲 `/last` 成功路径不可见   | 3 次空闲 `/last` 仅记录 inbound/command；但 `streamBubblesTotal` 每次都精确增加 1 | 无法从日志确认请求、响应、文本长度    |
| 模型错误原样发送              | 1 次 `textLength=3700`、`payloadLength=3698` 的错误作为单条 QQ 消息发送           | 用户收到大段错误噪音                  |
| steer 后 `streamBubbles` 归零 | `52839e0a` 最终 `streamBubbles=0`，实际发送 238 个流                              | `/qq-test-budget` 估算和 run 诊断误导 |
| `40034020` 可预测             | 两次均发生在 11–13 分钟静默 bash 之后，`lastFrameAgeMs=767.6s/699.4s`             | 恢复可用，但多一次失败帧和重放        |
| `40054005` 成因未定位         | 本次 0 次；238 个气泡/5,275 次流请求未复用 `msg_seq`                              | 仍需长期观察                          |

结论：**核心流式、恢复、重连逻辑不需要改**。本计划只做小范围日志、错误展示和诊断修正，不改 QQ 协议、流分片、`msg_seq` 语义或恢复策略。

## 2. 范围

### 2.1 本次要做

| ID  | 项目                                    | 优先级 | 是否必须       |
| --- | --------------------------------------- | ------ | -------------- |
| F1  | 空闲 `/last` 增加 `outbound` 元数据日志 | P2     | 是             |
| F2  | 模型错误文本截断到 500 字，记录原始长度 | P2     | 是             |
| F3  | `streamBubbles` 按活动流目标报告        | P3     | 可选           |
| F4  | 600 秒前主动 rotate 流                  | P3     | 可选（已完成） |
| F5  | `msg_seq` 分配诊断与 40054005 探针      | P3     | 仅调查         |

### 2.2 不做

- 不修改 `40034020`、`40034019`、`40054005` 的恢复语义。
- 不修改 `msg_seq` 分配器的单调性、TTL、LRU 上限。
- 不修改流分片、`MAX_FRAME_BYTES`、`replyType`、气泡策略。
- 不在本计划中修复 479 秒网关断线；该问题由 SDK/网络处理，pi-qq 只保留现有重连状态报告。
- 不引入新依赖。
- 不做 `BubbleWriter`、`RunFeedback`、`index.ts` 的大结构拆分。

## 3. 决策

| #   | 问题                                  | 决策                                                                                         | 理由                                                 |
| --- | ------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| D1  | 空闲 `/last` 的流式日志放哪个 scope？ | 改为 `outbound`，复用 `"stream timing"` 消息与 `phase: "last reply stream"`                  | `outbound` 登录后始终允许；不放开整个 `stream` scope |
| D2  | 模型错误截断多少？                    | 500 个码点，末尾加 `…`；日志记录原始长度                                                     | 覆盖常见错误；避免代理对被截断                       |
| D3  | `streamBubbles` 如何归属？            | 增加 `streamMsgId`，报告“活动流目标”；仅当没有活动流或与 `last.msgId` 相同时计算 `estimated` | steer 后两个目标不同，混算会误导                     |
| D4  | 是否本次做主动 rotate？               | 不做；作为独立实验                                                                           | 恢复已可用；主动 rotate 会增加气泡和竞态             |
| D5  | 是否为 40054005 改分配器？            | 不改；先加低量诊断/探针                                                                      | 本次未复现，盲改风险高                               |
| D6  | todo 如何更新？                       | 删除 >1 小时项；限流项收窄；保留 40054005 项                                                 | 见第 6 节                                            |

## 4. 修改明细

### 4.1 F1：空闲 `/last` 增加 `outbound` 日志

**状态**：已完成（2026-12-04）

**文件**

- `src/qq/reply-sender.ts`
- `test/qq/reply-sender.test.ts`
- `test/index.test.ts`

**改动**

`sendStreamReply()` 当前：

```ts
log.debug("stream", "stream timing", {
  phase: "last reply stream",
  msgId: shortId(target.msgId),
  textLength: text.length,
});
```

改为：

```ts
log.debug("outbound", "stream timing", {
  phase: "last reply stream",
  msgId: shortId(target.msgId),
  textLength: text.length,
});
```

保持字段不变，不记录完整文本。`outbound` 已由 `setLogGate` 在登录后允许；`stream` scope 继续只在 run 内允许。

**测试**

- `test/qq/reply-sender.test.ts`：用 `vi.spyOn(log, "debug")` 断言 `sendStreamReply` 调用 `("outbound", "stream timing", { phase: "last reply stream", msgId, textLength })`。
- `test/index.test.ts`：复用现有 “logs outbound metadata outside a run but keeps stream logs gated” 场景，确认 `outbound` 记录出现，`stream` 仍被过滤。
- 增加回归断言：日志不包含完整文本。

**验收**

- 空闲 `/last` 每次产生 1 条 `scope=outbound`、`phase=last reply stream` 记录。
- 记录包含短 `msgId` 与 `textLength`，不包含正文。
- `stream` scope 的空闲日志仍被过滤。

### 4.2 F2：模型错误截断

**状态**：已完成（2026-12-04）

**文件**

- `src/infra/display-format.ts`
- `test/infra/display-format.test.ts`
- `index.ts`
- `src/infra/log-message-keys.ts`
- `test/infra/log-message-keys.test.ts`
- `test/index.test.ts`

**改动**

在 `src/infra/display-format.ts` 增加码点安全截断：

```ts
export function truncateDisplayText(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const points = Array.from(text);
  return points.length <= maxChars ? text : `${points.slice(0, maxChars).join("")}…`;
}
```

在 `index.ts` 的错误分支：

```ts
const MAX_MODEL_ERROR_CHARS = 500;
// ...
const raw = msg.errorMessage ?? t("status.unknown");
const message = truncateDisplayText(raw, MAX_MODEL_ERROR_CHARS);
if (message !== raw) {
  log.warn("pi", "model error truncated", {
    originalLength: Array.from(raw).length,
    sentLength: Array.from(message).length,
    maxChars: MAX_MODEL_ERROR_CHARS,
  });
}
text = t("errors.model", { message });
```

在 `src/infra/log-message-keys.ts` 增加：

```ts
"model error truncated": "log.modelErrorTruncated",
```

不记录完整错误正文，避免把敏感或超长错误写入日志。完整错误仍可在 pi UI 中查看。

**测试**

- `test/infra/display-format.test.ts`：ASCII、中文、emoji（代理对）截断；短文本不变；`maxChars=0` 返回空串。
- `test/index.test.ts`：构造 `stopReason: "error"`、`errorMessage` 为 3,700 字的消息，断言发送文本长度 ≤ 500 + 前缀 + `…`，并记录 `originalLength=3700`。
- 短错误（如 116 字）不产生截断日志。

**验收**

- 3,698 字的错误 payload 不再原样进入 QQ。
- 日志保留 `originalLength`，便于排查。
- 不改变 `errors.model` 的本地化文案。

### 4.3 F3：`streamBubbles` 按活动流目标报告（可选）

**状态**：已完成（2026-12-04）

**文件**

- `src/quota/reply-quota.ts`
- `src/quota/reply-quota-report.ts`
- `src/infra/i18n.ts`
- `index.ts`（在 `stopIfRunning()` 中调用 `resetStreamTarget()`）
- `test/quota/reply-quota.test.ts`
- `test/quota/reply-quota-report.test.ts`

**问题**

`52839e0a` 在 15:53 收到 steer 后，`budget.last` 切到 `7c6238de`；活动流仍属于 `52839e0a`。最终 `runEnded` 显示 `streamBubbles=0`，`streamBubblesTotal=629` 正确，但活动 run 的气泡数不可见。

**改动**

- `BudgetSnapshot` 增加 `streamMsgId: string | null`。
- `observeInbound()` 不再重置 `streamMsgId` / `streamBubbles`，只更新 `last`；气泡归属由 `noteStreamBubble()` 在切到新目标时重置，避免 steer 把活动 run 的计数清零。
- 增加 `resetStreamTarget()`，在 `stopIfRunning()` / session 切换时清空活动流计数，避免跨 session 残留。
- `snapshot()` 返回活动流目标的气泡数：

```ts
streamMsgId: this.streamMsgId ?? null,
streamBubbles: this.streamMsgId ? this.streamBubbles : 0,
```

- `reply-quota-report.ts`：
  - 将现有 `diagnostics.budget.streamBubbles` 行改为“活动流：{msgId} / {count} 个气泡”；无活动流时显示 `—`。
  - `estimated` 仅当没有活动流，或 `streamMsgId === last.msgId` 时计算；否则显示 `—`（目标不同）。
  - 更新英文/中文 i18n 键。
- 保留 `streamBubblesTotal` 的跨 msgId 累计语义。

**测试**

- `test/quota/reply-quota.test.ts`：`observeInbound("msg-stream")` → 2 个 bubble → `observeInbound("msg-next")`，断言 `streamMsgId="msg-stream"`、`streamBubbles=2`；`remaining` 仍按 `msg-next`；调用 `resetStreamTarget()` 后活动计数清空。
- `test/quota/reply-quota-report.test.ts`：新增 `streamMsgId !== last.msgId` 场景，断言活动流行存在、`estimated` 为 `—`；新增无活动流场景，`estimated` 仍按最近入站计算。
- 更新现有 `BudgetSnapshot` fixture。

**验收**

- steer 后 `/qq-test-budget` 能看到活动流 `msgId` 和真实气泡数。
- 不再用不同 msgId 的 `remaining - streamBubbles` 计算估算值。
- 不影响任何发送逻辑。

### 4.4 F4：600 秒前主动 rotate

**状态**：已完成（2026-12-05）

**现状**

两次 `40034020` 都发生在长工具静默后：流从工具开始保持打开，超过约 600 秒，工具结果帧才失败。恢复已能送达，但多一次 400 和 buffer 重放。

**实现**

- `src/relay/stream-session.ts` 新增 `MAX_STREAM_AGE_MS = 570_000`；`AppendStream` 在首个 `generating` 帧发送成功后启动计时器，`done()` / `dispose()` 清除。
- `AppendStreamOptions` 新增 `maxAgeMs` 和 `onAge`；带 `streamMsgId` 的 resume 在构造时启动计时器。
- `BubbleWriter` 传入 `onAge`，同一流到点后入队 `rotateStream("age")`；`RotateReason` 增加 `"age"`。
- 若 rotate 时工具仍处于打开状态，下一次工具结果重发 `formatToolLine()` 头部，避免新气泡只有结果、没有工具上下文。
- 计时器与 `append` / `rotateStream` 共用 writer 队列；流已被替换时忽略旧流的到点回调。

**测试**

- `test/relay/stream-session.test.ts`：999ms 不触发、1000ms 触发一次、`dispose()` 后不再触发、`done()` 清除计时器。
- `test/relay/bubble-writer.test.ts`：fake timer 下长工具流 rotate；工具结果在新流中重发 `## 💻 bash` 头部。

**真实 QQ**

- 通过 `/reload` 加载 F4 代码后执行约 10 分钟的 `sleep 620` 工具。
- QQ 侧看到工具结果以 `## 💻 bash` 开头，并收到 `DONE`；未观察到 `40034020` 或缺失输出。

**风险与缓解**

- 长工具可能多一个气泡；`replyType: full` 的消息数略增。
- 计时器只对超过 570s 的流生效；普通短 run 不受影响。
- rotate 失败仍走现有 `handleStreamError`，恢复语义不变。

### 4.5 F5：`msg_seq` 诊断与 40054005 探针

**状态**：恢复路径已验证（2026-12-05）；根因待定

**现状**

本次 0 次 `40054005`；238 个气泡、5,275 次流请求未复用 `msg_seq`。这说明高气泡数和长 `msg_id` 不是充分原因，但根因仍未定位。

**低量诊断**

- `AppendStream` 首次分配 `msg_seq` 时，通过 `onDebug` 记录一次：

```text
msg seq allocated: msgId=<short> seq=<n> index=<n>
```

- `sendWithMsgSeq` 为文本/媒体/诊断发送分配 `msg_seq` 时，在 `outbound` scope 记录 `msgId`、`seq`（不记录正文）。
- 该日志只在 debug 级别，预计每条流/每次文本发送 1 行；如担心 volume，可只在 `seq === 0` 或检测到 seq 回退时记录。

**探针**

- 不新增生产命令。使用 `pi-qq-test` 的临时扩展注入一次重复 `msg_seq`，验证 `40054005` 恢复：新流、新 `msg_seq`、`index=0`、buffer 重放、最终 `delivered=true`。
- 若探针发现恢复缺口，再单独提修复。

**实验环境（2026-12-05）**

- `pi-qq-test/.pi/extensions/seq-probe.ts` 已创建，patch `MessageApi.prototype.sendC2CStreamMessage`：捕获首帧 `msg_seq`，在下一个同 `msg_id` 的新流上复用该 seq。
- 使用说明：`pi-qq-test/SEQ-PROBE.md`；日志：`pi-qq-test/.pi/pi-qq/seq-probe.log`。
- 启动：`pi -e ~/project/mine/pi-qq -e .pi/extensions/seq-probe.ts`；TUI 执行 `/seq-probe arm`，QQ 发送会产生至少两个流气泡的任务。
- 预期日志：`captured` → `injecting` → `duplicate-rejected`（40054005）→ `post-injection-frame`（新 seq、index=0、无 stream_msg_id）→ 恢复送达。
- 该实验验证恢复路径和真实 QQ 的去重行为，不证明历史故障的唯一根因。

**真实验证（2026-12-05）**

- 探针捕获 `ab59595e` 的 seq=0；下一个新流原 seq=1，被改成 seq=0 后真实 QQ 返回 `40054005`。
- 恢复请求使用新 seq=2、`index=0`、无 `stream_msg_id`；随后 `index=1` 带 `stream_msg_id`，`index=2` 为 DONE。
- 结论：`40054005` 的恢复路径完整可用。
- 注意：这是探针主动注入的重复 seq，不是自然发生的故障；根因仍未定位。

**不改分配器**

在复现前不修改 `allocateMsgSeq` 的 TTL、LRU、单调性；避免引入新的回归。

**验收**

- 下次出现 `40054005` 时，日志能看出：seq 是否从 0 重新开始、是否被 TTL/LRU 淘汰、是否来自不同发送路径。
- 无生产行为变化。

## 5. 测试与验证

### 5.1 单元/集成测试

| 变更 | 测试文件                                                                                         |
| ---- | ------------------------------------------------------------------------------------------------ |
| F1   | `test/qq/reply-sender.test.ts`、`test/index.test.ts`                                             |
| F2   | `test/infra/display-format.test.ts`、`test/infra/log-message-keys.test.ts`、`test/index.test.ts` |
| F3   | `test/quota/reply-quota.test.ts`、`test/quota/reply-quota-report.test.ts`                        |
| F4   | `test/relay/bubble-writer.test.ts`、`test/relay/stream-session.test.ts`                          |
| F5   | `test/relay/msg-seq.test.ts`、`test/relay/stream-session.test.ts`（诊断断言）                    |

### 5.2 CI

```bash
npm run lint
npm run typecheck
npm test
npm run format:check
npm pack --dry-run
```

### 5.3 真实 QQ 验证

1. **空闲 `/last`**：发送 `/last`，确认用户收到最近一次完成文本；日志出现 1 条 `outbound` / `phase=last reply stream`，含 `msgId` 和 `textLength`。
2. **模型错误**：用测试探针触发 `stopReason=error` + 长 `errorMessage`，确认 QQ 收到截断文本，日志有 `originalLength`。
3. **steer + `/qq-test-budget`**：run 中发送 steer，再执行 `/qq-test-budget`，确认“活动流”显示原 run 的 `msg_id` 和气泡数；`estimated` 不误算。
4. **回归**：长工具 >10 分钟，确认 `40034020` 恢复仍 `delivered=true`（不改恢复逻辑）。
5. **日志量**：对比修改前后 `/last` 与流式日志行数，确认没有明显膨胀。
6. **F4（已完成）**：`/reload` 加载 F4 后运行 `sleep 620`；QQ 侧看到结果新气泡带 `## 💻 bash` 头部并收到 `DONE`，未观察到 `40034020`。

## 6. 文档与发布

### 6.1 `doc/todo.md`

建议改为：

```md
# TODO

> 只记录未完成项目；已完成项目直接删除，不使用勾选状态。

## 1. 流式消息与网络的长期观察

> 状态：持续观察
> 更新：2026-12-04

- `429/50002` 限流下的流式重试与送达（真实日志尚未触发；`40034020` 的长工具静默和重连恢复已验证送达）。
- `40054005`（消息被去重）的成因。2.1.0 日志 0 次；同一 `msg_id` 238 个气泡、5,275 次流请求未复用 `msg_seq`。剩余怀疑：进程重启/分配器重置、重复 bot 实例、失败帧重试。
```

删除“1 小时以上的 `msg_id`”项；`40034020` 项收窄为限流；保留 `40054005`。

### 6.2 `CHANGELOG.md`

下一版本增加：

- Fixed：模型错误文本截断，避免超长错误原样发送到 QQ。
- Changed：空闲 `/last` 的流式回复记录 `outbound` 元数据；`/qq-test-budget` 区分最近入站与活动流目标。
- 注：不涉及 QQ 协议、流分片或恢复语义。

### 6.3 交付记录

实现并完成真实 QQ 验证后，按现有格式新增 `doc/archive/delivery.<next>.md`，记录：

- 本次 78.0 分钟 `msg_id` / 49 个 60 分钟后新流的验证；
- 两次 `40034020` 恢复与重连数据；
- 0 次 `40054005` 的观察；
- F1–F3 的真实验证结果。

### 6.4 发布

按 `AGENTS.md` 的发布流程：更新版本、`CHANGELOG.md`、打 `v*` tag，由 GitHub Actions 完成 lint/test/typecheck/format/pack、npm 发布和 GitHub Release。不要手工 `npm publish`。

## 7. 风险与回滚

| 风险                              | 影响                                       | 处理                                                    |
| --------------------------------- | ------------------------------------------ | ------------------------------------------------------- |
| F1 暴露 `msgId`/长度到 `outbound` | 低；这些字段已在 `outbound` 文本日志中出现 | 只记录短 `msgId` 和长度，不记录正文                     |
| F2 截断隐藏完整错误               | 用户看不到完整 provider 错误               | 日志记录原始长度；完整错误保留在 pi UI；不记录正文      |
| F3 诊断输出变化                   | `/qq-test-budget` 文案和测试变化           | 更新中英文 i18n 与报告测试；不影响发送                  |
| F4 计时器与额外气泡               | 长工具可能多一个气泡，计时器需避免竞态     | 已实施；默认 570s 触发；fake timer 与工具头重发测试覆盖 |
| F5 日志量增加                     | debug 日志略增                             | 只在 debug；可限制为 `seq===0` 或异常回退               |
| 真实 QQ 环境差异                  | 某些账号/客户端行为不同                    | 以本次日志为基线，保留 `doc/todo.md` 的长期观察项       |

回滚：F1–F3 相互独立，可单独 revert；均不改变送达路径。

## 8. 实施顺序

> 符号：✅ 已完成 · ⏳ 待执行/待验证 · ⬜ 未实施/未开始

- ✅ F1：`sendStreamReply` 日志 scope + 测试
- ✅ F2：`truncateDisplayText` + `index.ts` 截断 + 测试
- ✅ F3（可选）：`BudgetSnapshot.streamMsgId` + 报告 + 测试
- ✅ 更新 `doc/todo.md`、`CHANGELOG.md`
- ✅ `npm run lint` / `typecheck` / `test` / `format:check` / `pack --dry-run`
- ✅ 真实 QQ 验证 F1–F3（F2 仅单测）
- ✅ F4（可选）：570s 主动 rotate + 工具头重发
- ✅ F4 真实 QQ 验证（`/reload` + `sleep 620`）
- ✅ F5 探针恢复验证（真实 40054005 → 新流 seq=2/index=0 → DONE）
- ✅ 新增交付记录 `doc/archive/delivery.2.1.1.md`
- ✅ 打 `v2.1.1` tag 并推送，由 GitHub Actions 发布

## 9. 实施记录

### 2026-12-04 F1

- 改动：`src/qq/reply-sender.ts` 的 `sendStreamReply()` 日志 scope 从 `stream` 改为 `outbound`；字段保持不变。
- 测试：`test/qq/reply-sender.test.ts` 新增 outbound 记录与“不记录正文”断言。
- 验证：`npx vitest run test/qq/reply-sender.test.ts` 通过（22 tests）。

### 2026-12-04 F2

- 改动：
  - `src/infra/display-format.ts` 新增 `truncateDisplayText()`（码点安全）。
  - `index.ts` 的模型错误分支截断到 500 码点，并记录 `originalLength` / `sentLength` / `maxChars`。
  - `src/infra/log-message-keys.ts` 新增 `log.modelErrorTruncated`。
- 测试：
  - `test/infra/display-format.test.ts` 覆盖 ASCII、中文、emoji 代理对和空上限。
  - `test/infra/log-message-keys.test.ts` 覆盖新日志键。
  - `test/index.test.ts` 覆盖 3,700 字错误截断、日志字段和发送长度上限。
- 验证：`npx vitest run test/infra/display-format.test.ts test/infra/log-message-keys.test.ts test/index.test.ts` 通过（26 tests）。

### 2026-12-04 F3

- 改动：
  - `src/quota/reply-quota.ts`：`BudgetSnapshot` 增加 `streamMsgId`；`observeInbound()` 不再重置活动流计数；新增 `resetStreamTarget()`；`snapshot()` 返回活动流目标字段。
  - `src/quota/reply-quota-report.ts`：活动流行显示 `msgId + 气泡数`；仅当没有活动流或活动流与最近入站是同一 `msgId` 时计算 `estimated`。
  - `src/infra/i18n.ts`：更新中英文 `diagnostics.budget.streamBubbles`，新增 `streamBubblesNone`。
  - `index.ts`：`stopIfRunning()` 调用 `budget.resetStreamTarget()`。
- 测试：
  - `test/quota/reply-quota.test.ts` 覆盖 steer 后活动流保留、切换目标、`resetStreamTarget()`。
  - `test/quota/reply-quota-report.test.ts` 覆盖活动流与最近入站不同时 `estimated` 为 `—`，以及无活动流时仍按最近入站计算。
- 验证：`npx vitest run test/quota/reply-quota.test.ts test/quota/reply-quota-report.test.ts` 通过（12 tests）；`npm test` 全量通过（27 files / 287 tests）。

### 2026-12-04 文档与 CI

- 更新 `doc/todo.md`：删除“1 小时以上 `msg_id`”项；`40034020` 收窄为限流项；补充 `40054005` 证据。
- 更新 `CHANGELOG.md`：新增 `[Unreleased]`，记录 F1–F3 的 Fixed/Changed 条目。
- 验证：
  - `npm run lint` 通过
  - `npm run typecheck` 通过
  - `npm test` 通过（27 files / 287 tests）
  - `npm run format:check` 通过
  - `npm pack --dry-run` 通过（54 files）
- F4（主动 rotate）与 F5（`msg_seq` 探针）按计划未实施；保留为后续实验/调查。

### 2026-12-05 真实 QQ 验证（F1/F3 完成）

- F1 行为：空闲 `/last` 收到与上次一致的文本，约 1s。
- F1 日志：`2026-12-05T03:08:58.230Z`，`scope=outbound`，`msgKey=log.streamTiming`，`phase=last reply stream`，`msgId=bc09137c`，`textLength=44`。
- F3 行为：steer 后 `/qq-test-budget` 输出符合预期：
  - 最近入站：`b225a5c5`
  - 活动流：`65c5ca88` / 3 个气泡
  - 预计剩余：`—（仅诊断）`
  - 已记录：被动 0 / 流式 5 / 0 个 msgId
- 说明：被动 0 和 tracked 0 是因为本次没有文本被动回复；流式气泡不计入 limiter，属于现有设计。
- F2：长错误路径由单测覆盖（3,700 → 501 码点），未启动真实长错误探针。

### 2026-12-05 2.1.1 发布准备

- `package.json` / `package-lock.json` 版本更新为 `2.1.1`。
- `CHANGELOG.md` 将 `[Unreleased]` 转为 `[2.1.1] - 2026-12-05`，并补 `[2.1.1]` 链接。
- 新增 `doc/archive/delivery.2.1.1.md`，记录本次范围、验证和风险。
- `doc/todo.md` 保持限流与 `40054005` 两个长期观察项。
- 待执行：`git tag v2.1.1` 并推送，由 GitHub Actions 完成发布。

### 2026-12-05 2.1.1 发布

- `v2.1.1` tag 已推送；GitHub Actions run `47475952478` 完成（37s）。
- GitHub Release：<https://github.com/CQ-Developer/pi-qq/releases/tag/v2.1.1>，包含 `.tgz` 和 `SHA256SUMS`。
- npm：`@chen_hu_hu/pi-qq@2.1.1` 已发布，`latest` 已更新为 `2.1.1`。
- `~/.pi/agent/pi-qq.json` 已恢复为 `{}`（默认 silent）。

### 2026-12-05 F4

- 改动：
  - `src/relay/stream-session.ts`：`MAX_STREAM_AGE_MS = 570_000`；`AppendStream` 在首个 generating 帧后启动计时器；`done()` / `dispose()` 清除；支持 `maxAgeMs` / `onAge`。
  - `src/relay/bubble-writer.ts`：`onAge` 入队 `rotateStream("age")`；工具流被 rotate 后，下一个工具结果重发 `formatToolLine()` 头部。
- 测试：
  - `test/relay/stream-session.test.ts`：999ms 不触发、1000ms 触发一次、`dispose()` / `done()` 清除计时器。
  - `test/relay/bubble-writer.test.ts`：fake timer 下长工具流 rotate，结果新流包含工具头部。
- 验证：`npm test` 通过（27 files / 290 tests）；lint、typecheck、format:check 通过。
- 真实 QQ：`/reload` 后执行 `sleep 620`，QQ 侧看到结果以 `## 💻 bash` 开头并收到 `DONE`，未观察到 `40034020`。
- 发布状态：F4 在 2.1.1 之后，当前位于 `CHANGELOG.md` 的 `[Unreleased]`；版本号仍为 `2.1.1`，建议作为 2.2.0 发布。

### 2026-12-05 F5 实验环境

- 创建 `pi-qq-test/.pi/extensions/seq-probe.ts`：patch `MessageApi.prototype.sendC2CStreamMessage`，捕获首帧 `msg_seq`，在下一个同 `msg_id` 的新流复用该 seq。
- 创建 `pi-qq-test/SEQ-PROBE.md`：启动、`/seq-probe arm`、任务示例、日志判读和停止步骤。
- 探针日志写入 `pi-qq-test/.pi/pi-qq/seq-probe.log`，只记录短哈希 ID 和请求元数据。
- 预期验证：`40054005` 真实拒绝 → 新流 / 新 `msg_seq` / `index=0` / buffer 重放 → 恢复送达。
- 状态：环境已建，待真实 QQ 运行；不改生产代码和分配器。

### 2026-12-05 F5 探针结果

- 真实 QQ 返回 `40054005`：`ab59595e` 的首流 seq=0 被复用到下一个新流（原 seq=1）。
- 恢复：新流 seq=2、`index=0`、无 `stream_msg_id`；随后 `index=1` 带 `stream_msg_id`，`index=2` 为 DONE。
- 结论：恢复路径通过；根因仍未定位，探针注入是主动构造，不是自然复现。
- 探针日志：`pi-qq-test/.pi/pi-qq/seq-probe.log`。
