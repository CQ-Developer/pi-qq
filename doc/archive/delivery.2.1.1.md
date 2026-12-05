# pi-qq delivery 2.1.1

> **Delivery record.** 2.1.1 is a small observability and diagnostics release: idle `/last` replies now leave an `outbound` log record, long model errors are truncated before reaching QQ, and the reply-budget diagnostics distinguish the active stream target from the last inbound target. No QQ protocol, stream framing, or recovery behavior changed. See [README](../../README.md) for current user-facing behavior.
> Version: 2.1.1
> Date: 2026-12-05
> Previous: [delivery.2.1.0.md](./delivery.2.1.0.md).
> Open work: [doc/todo.md](../todo.md).

## 1. Scope

2.1.1 is based on the 2026-12-02–04 logs (32,551 lines / 7.7 MiB, 16 QQ runs, 4.70 active hours):

- Make idle `/last` stream replies visible in the `outbound` log without exposing reply text.
- Truncate long model errors before sending them to QQ and record the original length.
- Report stream-bubble diagnostics for the active stream target, not only for the latest inbound message.
- Record the verified long `msg_id` and `40034020` recovery observations without changing the relay logic.

Out of scope:

- QQ protocol, stream framing, bubble rotation, or recovery semantics.
- The `msg_seq` allocator's TTL, LRU cap, or monotonic allocation.
- Proactive stream rotation before the platform's 600-second limit.
- The 479-second gateway outage; that remains an SDK/network concern.
- Large structural refactors in `BubbleWriter`, `RunFeedback`, or `index.ts`.

## 2. Findings

The logs validated the delivery path:

| Observation                                                  | Result                                                                                                                           |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| QQ runs                                                      | 16/16 `delivered=true`                                                                                                           |
| Real `40034020`                                              | 2/2 recovered; both runs delivered                                                                                               |
| Reconnects during runs                                       | 4; all recovered in 1.5–2.3 s with no delivery loss                                                                              |
| `429/50002`                                                  | 0                                                                                                                                |
| `40054005`                                                   | 0                                                                                                                                |
| `stream unavailable` / `DONE failed` / `bubble split failed` | 0                                                                                                                                |
| Longest `msg_id` use                                         | 78.0 minutes; 238 streams; 49 new streams after 60 minutes                                                                       |
| Idle `/last`                                                 | 3 commands; each added exactly 1 stream bubble, but requests were invisible because `stream`/`qqbot` logs are gated outside runs |
| Model error                                                  | One 3,698-character payload sent verbatim to QQ                                                                                  |
| Steer diagnostics                                            | `streamBubbles=0` after a steer even though 238 bubbles were sent for the original target                                        |

The 78.0-minute observation has a caveat: a steer arrived at 15:53:45Z, so if QQ refreshes the passive window on new inbound traffic, the conservative age from the last inbound is 58.8 minutes.

## 3. Decisions

| #   | Question                                        | Decision                                                                                                                                                  |
| --- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Where should idle `/last` log its stream reply? | Use the `outbound` scope with `phase: "last reply stream"`, short `msgId`, and `textLength`; do not log reply text.                                       |
| D2  | How long may a model error be?                  | Truncate to 500 code points plus `…`; log `originalLength`, `sentLength`, and `maxChars`. Do not log the full error text.                                 |
| D3  | How should stream bubbles be attributed?        | Track the active stream target separately from `last.msgId`; `estimated remaining` is computed only when there is no active stream or both targets match. |
| D4  | Should this release rotate streams proactively? | No. The existing `40034020` recovery is verified; proactive rotation remains a separate experiment.                                                       |
| D5  | Should the `msg_seq` allocator change?          | No. The 238-bubble run showed no sequence reuse; the `40054005` cause remains open.                                                                       |
| D6  | How is the TODO updated?                        | Remove the completed `msg_id` item, narrow the `40034020` item to rate limiting, and keep `40054005` with the new evidence.                               |

## 4. Implementation

| Area                   | Files                                                                                                                                                                                                       | Change                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `/last` observability  | `src/qq/reply-sender.ts`                                                                                                                                                                                    | Stream reply metadata logged under `outbound`.                                           |
| Model error truncation | `index.ts`, `src/infra/display-format.ts`, `src/infra/log-message-keys.ts`                                                                                                                                  | Code-point-safe truncation; `log.modelErrorTruncated`.                                   |
| Budget diagnostics     | `src/quota/reply-quota.ts`, `src/quota/reply-quota-report.ts`, `src/infra/i18n.ts`, `index.ts`                                                                                                              | Active stream target, active bubble count, target-aware estimate, reset on session stop. |
| Tests                  | `test/qq/reply-sender.test.ts`, `test/index.test.ts`, `test/infra/display-format.test.ts`, `test/infra/log-message-keys.test.ts`, `test/quota/reply-quota.test.ts`, `test/quota/reply-quota-report.test.ts` | Coverage for the three changes.                                                          |
| Documentation          | `doc/todo.md`, `CHANGELOG.md`, `doc/fix.md`                                                                                                                                                                 | Updated open work, release notes, and implementation record.                             |

## 5. Verification

### 5.1 Automated

- 27 test files, **287 tests passed**.
- `npm run lint`, `npm run typecheck`, `npm run format:check`, and `npm pack --dry-run` pass.
- New coverage includes outbound `/last` metadata, 3,700 → 501 code-point truncation, and active-stream budget reporting after a steer.

### 5.2 Real QQ

| Case                      | Result                                                                                                                                                          |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Idle `/last`              | User received the same last text in about 1 s. Log: `2026-12-05T03:08:58.230Z`, `scope=outbound`, `phase=last reply stream`, `msgId=bc09137c`, `textLength=44`. |
| Steer + `/qq-test-budget` | Last inbound `b225a5c5`; active stream `65c5ca88` / 3 bubbles; estimated remaining `—`; recorded passive 0 / stream 5 / 0 msgId.                                |
| Long model error          | Covered by unit tests; no real 3,700-character probe was run.                                                                                                   |
| `40034020` regression     | No code change; the 2026-12-02–04 logs show two recoveries with `delivered=true`.                                                                               |

The `passive 0 / 0 msgId` budget record is expected: the session used streamed replies, and stream bubbles are not committed through the passive text limiter.

## 6. Risks and limitations

| Risk                            | Impact                                                                                  | Handling                                                                                             |
| ------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| No real long-error probe        | The QQ-facing truncation path is covered by unit tests but not by a real provider error | Keep the unit coverage; run a test probe if a long error recurs.                                     |
| `40034020` on long silent tools | A failed frame and buffer replay occur after 600 s of stream silence                    | The existing fresh-stream recovery is verified; proactive rotation remains a follow-up experiment.   |
| `40054005` cause unknown        | A duplicate `msg_seq` can still interrupt a stream                                      | 2.1.1 makes the outbound metadata more observable; the allocator is unchanged.                       |
| No observed `429/50002`         | The rate-limit retry path is unit-tested but not exercised by real traffic              | Keep the TODO item and test with an injected rate limit if needed.                                   |
| 78-minute `msg_id` caveat       | A steer at 19 minutes prevents isolating an absolute TTL                                | Treat 78.0 minutes as practical evidence; use a no-inbound control test for an absolute measurement. |
| 479-second gateway outage       | A message arriving during the outage may not be delivered                               | Monitor; the SDK reconnects and the extension reports state changes.                                 |

## 7. Open items

Active work is tracked in [doc/todo.md](../todo.md):

- `429/50002` rate-limit retry and delivery under real traffic.
- The cause of duplicate `msg_seq` (`40054005`).
- Optional: proactive stream rotation before 600 s.

## 8. References

- Implementation plan and execution record: [doc/fix.md](../fix.md).
- Code: `src/qq/reply-sender.ts`, `src/infra/display-format.ts`, `src/infra/log-message-keys.ts`, `src/quota/reply-quota.ts`, `src/quota/reply-quota-report.ts`, `index.ts`.
- Tests: `test/qq/reply-sender.test.ts`, `test/index.test.ts`, `test/infra/display-format.test.ts`, `test/infra/log-message-keys.test.ts`, `test/quota/reply-quota.test.ts`, `test/quota/reply-quota-report.test.ts`.
- Previous delivery: [delivery.2.1.0.md](./delivery.2.1.0.md).
