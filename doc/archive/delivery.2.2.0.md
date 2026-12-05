# pi-qq delivery 2.2.0

> **Delivery record.** 2.2.0 adds proactive stream rotation before QQ's ~600-second stream lifetime expires. A long-running tool stream is rotated after 570 seconds, and a tool result that lands in the new bubble repeats the tool header. No QQ protocol, stream framing, `msg_seq` allocation, or recovery semantics changed. See [README](../../README.md) for current user-facing behavior.
> Version: 2.2.0
> Date: 2026-12-05
> Previous: [delivery.2.1.1.md](./delivery.2.1.1.md).
> Open work: [doc/todo.md](../todo.md).

## 1. Scope

2.2.0 addresses the predictable `40034020` failures seen after long silent tools:

- Rotate an open stream after 570 seconds, leaving a 30-second margin before the platform's ~600-second lifetime.
- Keep the writer queue and recovery path unchanged.
- Re-emit the tool header on the first tool result after an age rotation.
- Verify the change against real QQ with a 10-minute tool.
- Keep the `40054005` root-cause investigation separate and test-only.

Out of scope:

- QQ protocol, stream framing, bubble rotation policy outside the age timer.
- `msg_seq` allocator TTL, LRU, or monotonicity.
- `40034020` / `40034019` / `40054005` recovery semantics.
- Proactive rotation for short streams or a configuration switch.
- The 479-second gateway outage; that remains an SDK/network concern.

## 2. Findings

The 2026-12-02–04 logs showed two real `40034020` errors:

| Time                 | Stream idle | Context          | Recovery                                      |
| -------------------- | ----------- | ---------------- | --------------------------------------------- |
| 2026-12-02 13:54:26Z | 767.6 s     | 12m48s bash tool | fresh stream, buffer replay, `delivered=true` |
| 2026-12-02 14:30:11Z | 699.4 s     | 11m40s bash tool | fresh stream, buffer replay, `delivered=true` |

Both runs delivered, but each cost a failed frame and a replay. A proactive rotation avoids that predictable failure.

## 3. Decisions

| #   | Question                         | Decision                                                                                                                            |
| --- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Where is the age timer?          | `AppendStream` starts a 570-second timer after the first successful `generating` frame. `done()` and `dispose()` clear it.          |
| D2  | How is the stream rotated?       | `BubbleWriter` receives `onAge`, enqueues `rotateStream("age")`, and ignores the callback if the stream has already been replaced.  |
| D3  | What happens to a tool block?    | If the tool is still open, `pushToolResult()` prefixes the result with `formatToolLine()` so the new bubble keeps the tool context. |
| D4  | Is the allocator changed?        | No. The existing per-`msg_id` monotonic allocator is unchanged.                                                                     |
| D5  | Is the `40054005` probe shipped? | No. It is a test-only extension in `pi-qq-test`; the production package has no probe command.                                       |

## 4. Implementation

| Area             | Files                                                                   | Change                                                                                                                                               |
| ---------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stream age timer | `src/relay/stream-session.ts`                                           | `MAX_STREAM_AGE_MS = 570_000`; `maxAgeMs` / `onAge` options; timer starts after the first generating frame and is cleared on `done()` / `dispose()`. |
| Writer rotation  | `src/relay/bubble-writer.ts`                                            | `onAge` enqueues `rotateStream("age")`; old-stream callbacks are ignored; `ageSplitTool` re-emits the tool header on the next result.                |
| Tests            | `test/relay/stream-session.test.ts`, `test/relay/bubble-writer.test.ts` | Fake-timer age tests and tool-header split coverage.                                                                                                 |
| Documentation    | `CHANGELOG.md`, `doc/todo.md`                                           | Release notes and remaining long-term observations.                                                                                                  |

## 5. Verification

### 5.1 Automated

- 27 test files, **290 tests passed**.
- `npm run lint`, `npm run typecheck`, `npm run format:check`, and `npm pack --dry-run` pass.
- New coverage: 999 ms no rotation, 1000 ms one rotation, `dispose()` / `done()` timer cleanup, and the tool-header repeat after an age split.

### 5.2 Real QQ

| Case                         | Result                                                                                                                                                                                                                 |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Long tool                    | After `/reload`, a `sleep 620` tool ran for about 10 minutes. The result appeared in a new bubble starting with `## 💻 bash`, and `DONE` was received. No `40034020` or missing output was observed.                   |
| `40054005` probe (test-only) | Injected `msg_seq=0` on the next new stream for `ab59595e`; real QQ returned `40054005`. Recovery used a new stream with `seq=2`, `index=0`, no `stream_msg_id`, then `index=1` with the stream id and `index=2` DONE. |

The `40054005` test verifies the recovery path, not the original duplicate-`msg_seq` cause. The probe was removed after verification.

## 6. Risks and limitations

| Risk                          | Impact                                                                              | Handling                                                                             |
| ----------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Long tools may add one bubble | `replyType: full` sends one more message when a tool exceeds 570 s                  | The split keeps the tool header; the timer only affects streams older than 570 s.    |
| Timer restarts on resume      | A resumed stream gets a fresh 570-second window rather than the original stream age | `40034020` recovery remains as the fallback.                                         |
| `40054005` root cause unknown | A duplicate `msg_seq` can still interrupt a stream                                  | The allocator is unchanged; the recovery path is verified and the TODO remains open. |
| No observed `429/50002`       | The rate-limit retry path remains unexercised by real traffic                       | Keep the TODO item; use an injected rate limit when needed.                          |
| Gateway outage                | A message arriving during a multi-minute outage may not be delivered                | The SDK reconnects and the extension reports state changes.                          |

## 7. Open items

Active work is tracked in [doc/todo.md](../todo.md):

- `429/50002` rate-limit retry and delivery under real traffic.
- The cause of duplicate `msg_seq` (`40054005`).

## 8. References

- Code: `src/relay/stream-session.ts`, `src/relay/bubble-writer.ts`.
- Tests: `test/relay/stream-session.test.ts`, `test/relay/bubble-writer.test.ts`.
- Previous delivery: [delivery.2.1.1.md](./delivery.2.1.1.md).
