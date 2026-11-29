# Stream window and reverse-scrolling review

Reviewed against `15f6b19ea` on 2026-11-28. The reported symptom is viewport drift and fewer items when reversing direction, restored after scrolling to the end and back. A blank list was not reported.

## Reproduced defects

| ID   | Source                                           | Input → observed output                                                                                                                            | Required correction                                                                                                                                           |
| ---- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SC-1 | `reader-worker.ts:load`, `source.ts:windowQuery` | 151 rows; window 60; start key 141 → 11 held rows. Slide -25 → rows 116–151 (36). Slide +25 → same 36. Seek tail → 60 rows; reverse then holds 60. | Fill the requested window from the available opposite edge when the requested start is near the end. Preserve bounded keyset reads and exact counts.          |
| SC-2 | `tasks/panel-streams.ts:createTaskList`          | Start near tail with fit 20 → 70 rows. Increase fit to 40 → still 70, although requested window is 90.                                             | Resizing must preserve the viewed task and fill the new window. SC-1 is the underlying SQL defect; do not create a second pagination implementation in Tasks. |
| SC-3 | `streams/gui.ts:createStream`, `open`, `guard`   | Head window → slide +25 → first row 26. Lose server stream and emit resync → first row 1.                                                          | Recover the current window, not the original opening anchor. Preserve intentional head/tail following.                                                        |
| SC-4 | `streams/gui.ts:createStream`, `apply`, `open`   | Delay an old read at first row 76. Recover, then seek to row 300. Release old read → first row 76.                                                 | Reject responses from the previous opening. Sequence numbers belong to one opening; resetting `applied` alone is insufficient.                                |
| SC-5 | `streams/gui.ts:guard`, `open`                   | Two concurrent reads return `unknown_stream` → three total opens (initial plus two recovery opens).                                                | Share one recovery operation. Ensure delayed failures from an old opening cannot restart its successor.                                                       |
| SC-6 | `streams/host-source.ts:fill`                    | Host list 1–100; window 10; centered key 3 → rows 1–7.                                                                                             | Fill the available opposite side when the near-head centered read is short. SQL and host sources must keep the same full-window behavior.                     |

SC-1/SC-2 reproduce the changing held-row count that matches the user's report. These tests do not establish that every observed Desktop jump had this cause. SC-3 through SC-5 affect every consumer of `createStream`, including Tasks, Radar, Models and Trajectory; they do not require a Tasks-specific cursor implementation.

## Regression tests

[regressions.patch](regressions.patch) adds executable tests to the existing test suites, with real reader/RPC frames and test-only transport delays. It changes only test code and fixtures. Apply it in the implementation worktree; keep the tests with the fixes. It is retained as a patch so the integrated branch does not acquire knowingly failing tests before the correction.

Commands and results before production changes:

- `bun test --timeout 120000 test/streams/gui.test.tsx`: 3 existing pass, 3 new fail (SC-3/4/5).
- `bun test --timeout 120000 src/streams/reader-worker.test.ts test/observation-panels/tasks-streams.test.ts`: 31 existing pass, 2 new fail (SC-1/2).
- `bun test --timeout 120000 src/streams/host-source.test.ts`: 10 existing pass, 1 new fail (SC-6).
- `bun run verify`: passes formatting, auto-fix lint, read-contract checks and typecheck; 118 lint warnings, no errors. No production correction is included in this review.

The SQL regression covers both ascending and descending order and all three frame transports after the first failing assertion is corrected. The existing randomized SQL test additionally compares windows with SQL OFFSET truth for ties, nulls, filters and large direction changes. Existing host tests exercise refresh during moves and duplicated/reordered/lost hints.

## Consumer review and additional acceptance

- `tasks/panel.tsx:captureAnchor` and its item-key effect restore the viewport using a keyed row and pixel offset. The edge effect selects a slide from the virtual range. Test rapid direction changes across multiple windows, expanded dependency rows, live updates and a resize near either edge. Assert the same visible task and pixel offset across a frame that inserts/removes rows above it; assert no duplicates, omissions or unsolicited opposite-direction movement. Do not substitute a test for an empty list.
- `tasks/panel-streams.ts:createTaskList` clears `moving` on every items frame. `radar/history-list.tsx:OlderRows` does the same. A refresh is not intrinsically a move receipt. This is a source-level race candidate, not a reproduced failure in this review; prove it with controlled delivery before changing the locking contract. `toEdge`/`reveal` also issue seeks independently of that flag.
- `trajectory-panel/panel-state.ts:follow` slides from its time range without a move-completion signal. Apply shared client recovery fixes first; verify rapid range reversal with delayed frames rather than adding another local lock by assumption.
- `streams/host-source.ts:enqueue` already serializes moves and refreshes. Reuse this property; SC-6 does not require replacing the host cursor model.
- `streams/source.ts:beyond` builds mixed-direction/null-aware keysets with a stable key tail. The passing randomized SQL tests provide no reason to replace this predicate.
- `tasks/selection-cursor.ts:selectionCursor` belongs to agent task-query pagination, not the virtualized GUI. It binds explicit-state cursors to project/session/filter identity. Do not conflate its query cursor with the GUI stream's move/seek protocol.

Implement as one coherent stream correctness repair, with shared client and source corrections, the regression patch, and focused consumer tests. Architect chooses the implementation and integration order against active work. No new task states, admission gates, arbitrary page ceilings, timeouts or feature modes are needed. After integration, rebuild/reload the regular Desktop and exercise forward/reverse fast scrolling, resize, expansion and live refresh in the real Tasks panel.
