# LZ-310 integration review, round 1

Review `e345c312-e7d5-4cf0-b857-9ca9a8ed0606`, candidate `7c6855df3`.
Task-scoped review against its composed main parent `4e217901d`; the supplied range
also includes main's intervening Automata and lifecycle work, not a second task-owned feature.
No live/private data, Root bundle, service reload or push was used.

## Findings and decisions

| Source finding                                                                         | Cause                                                                                                                                                             | Repair / disposition                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime.ts` duplicate `TaskSpec` imports                                              | Conflict composition copied the type import twice. `bun run verify` failed TS2300 at both declarations.                                                           | Removed the duplicate.                                                                                                                                                                                                                                                              |
| `submitPlan()` accepted a valid draft immediately after `stop()`                       | `stopped` changed synchronously, but `RuntimeOperations.closed` changed only after shutdown's first await. Two admission authorities disagreed.                   | Removed the helper's closed state. It reads the runtime's existing stopped flag and only tracks/drains promises. The new regression failed before this repair.                                                                                                                      |
| Renamed `startTaskNow` exceeded Fallow complexity limits                               | Composition kept main's monolithic Start body rather than the worker's older split.                                                                               | Extracted caller/task validation and route/execution lookup. Preserved manual Start stop guards, Automata authority, workspace capture and plan admission. No new workflow, timer or durable state.                                                                                 |
| `runtime-start-routes.test.ts` retirement fixture failed before reaching its assertion | Its positional `INSERT ... SELECT` supplied 10 values after main added `wait_context`, the 11th column.                                                           | Named the ten authored columns; the regression now reaches its original reservation assertion.                                                                                                                                                                                      |
| Retired reconstruction reopened its repository on an empty late page                   | `newMessages()` only yielded nonempty pages. An empty result bypassed the caller's `assignmentIsCurrent()` fence and called `readRow()` on the closed repository. | Extended the existing cursor reader with a caller lifetime predicate. Check it and `repository.isClosed` before initial access, after the host await, and after a yielded page resumes. Retirement throws `AbortError`; reconstruction handles it as stale without recording a gap. |

The empty-page production regression is the existing replacement-recovery test with one additional
`empty-context` case. Before the repair: two cases passed, the empty case failed `isClosed === true`.
All original replacement capture, ordering, concurrency and late-content assertions remain.
Cursor unit tests also cover empty/nonempty late results and retirement while consuming a page
with the repository still open. Normal paging and independent tool-count cursors remain tested.

Start lifetime tests now suspend at session lookup, worker-model lookup and workspace lookup.
Each asserts the exact disposed result, no new plan, and a still-closed repository after shutdown.
Submission tests distinguish immediate refusal after stop from draining an already-admitted draft.

## Check results

Environment: checkout dependencies already installed; Bun `1.4.4-canary.1 (da867c60b)`.
No exported variables, home configuration changes or external SDK installation were needed.
Builds wrote only this review worktree's ignored `dist`, not the live checkout.

| Exact command                                                                                                                                                                                                                                              | Observed results                                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run verify && git diff --check`                                                                                                                                                                                                                       | Initial candidate: exit 1, duplicate `TaskSpec`. Passing after repair. A later review-added test briefly failed typecheck (Bun `test.each` array unpacking); fixed to boolean cases, final exit 0. Formatter/lint autofixes ran; existing unrelated lint warnings remain. |
| `bun test --timeout 120000 ./test/native-lifetime/`                                                                                                                                                                                                        | First added admission test reached its second assertion with an incorrect `null` expectation: 4 pass / 1 fail. Corrected to `undefined`: 6 pass, then expanded manual-stop coverage: final 8 pass / 0 fail, 31 assertions.                                                |
| `bun test --timeout 120000 src/core/host-messages.test.ts src/progress/native.test.ts src/progress/reconstruction.test.ts src/runner/runtime-start-routes.test.ts src/core/reload.test.ts`                                                                 | First run: 79 pass / 1 fail (positional fixture insert). After fixture repair: 80 pass. After empty-page repair and added tests: final 84 pass / 0 fail, 686 assertions. Reload fixture logs its existing missing `ctx.session.list` warning; tests pass.                 |
| `bun run build:server`                                                                                                                                                                                                                                     | Exit 0, including after the final cursor repair.                                                                                                                                                                                                                          |
| `bun test --timeout 120000 test/native-lifetime/runtime-stop-start.test.ts`                                                                                                                                                                                | Red admission reproduction: 2 pass / 1 fail; the post-stop draft unexpectedly resolved.                                                                                                                                                                                   |
| `bun test --timeout 120000 src/runner/runtime-start-routes.test.ts --test-name-pattern 'F-S4-2'`                                                                                                                                                           | 1 pass, 21 filtered, after explicit insert columns.                                                                                                                                                                                                                       |
| `bun test --timeout 120000 src/progress/native.test.ts --test-name-pattern 'replacement recovery takes ownership'`                                                                                                                                         | Before cursor repair: 2 pass / 1 fail, 36 filtered; empty late page reopened the repository.                                                                                                                                                                              |
| `bun test --timeout 120000 src/core/host-messages.test.ts src/progress/native.test.ts --test-name-pattern 'late page\|retirement while consuming\|replacement recovery takes ownership'`                                                                   | After repair: 6 pass / 0 fail, 46 filtered, 60 assertions.                                                                                                                                                                                                                |
| `bun test --timeout 120000 src/runner/runtime-verification.test.ts src/runner/verification-activities.test.ts src/runner/scheduler-coordinator.test.ts src/core/core.test.ts src/runner/lifecycle-machines.test.ts src/runner/lifecycle-dead-ends.test.ts` | 60 pass / 0 fail, 1,205 assertions, on both runs (before/after route extraction). Includes shutdown cancellation, uncertain subprocess settlement, registry handoff and XState graph checks.                                                                              |
| `bun test --timeout 120000 src/runner/runtime-combined.test.ts --test-name-pattern 'reviewed combined merge removes'`                                                                                                                                      | Exit 1: 0 pass / 1 fail, 24 filtered. Expected `accepted` metadata, received `queue-review`. Remains an actual failed check, not replaced by the probes below.                                                                                                            |

## Inherited combined-cleanup failure: LZ-311

The isolated failure is deterministic in this review, not dismissed as intermittent.
An owned-fixture `bun --eval` probe showed plan state `accepted`, both nodes accepted, and a single
native inbox carrier with `queue-review` metadata. The delivery ledger recorded both `accepted`
and `queue-review` as delivered. `OutcomeDelivery.deliverSession()` selects the last row as carrier
and summarizes the others; carrier status alone is not the acceptance record.

A second `bun --eval` probe intercepted only `runner/runtime.ts` with the untouched
`git show 4e217901d:src/runner/runtime.ts` through `Bun.plugin`. It confirmed one interception,
plan state `accepted` and inbox statuses `["queue-review"]`: the operation wrapper did not cause it.

A third owned-fixture probe merged the accepted artifact, called the existing
`acceptIntegrationReview()` fixture helper, then issued the normal `integrated` command and tick.
It reached `integrated`, completed four native worktree removals, and left only the fixture root.
The original failing test also omits that now-required managed review and assumes three removals.
These probes diagnose obsolete fixture expectations; they do not prove that test's foreign-work
and notice-preservation assertions pass. Per staging instructions, LZ-311 retains this residual
repair. This review does not claim the historical 520-pass/1-fail broad run was rerun or cleared.

## Audit and limits

Read the task's durable baseline `d320bfea-7205-42dc-80e4-d71b34820e01` and follow-up
`ef2efea5-9ae6-4433-8a27-cf22a2a623ce` for relevant runtime complexity findings before scanning.
Scoped working-tree Fallow first reported the renamed Start body (cognitive 23, cyclomatic 21).
The first extraction still had cognitive 16; route extraction cleared it without suppression.
Final scoped audit over the changed source/tests plus the task's retained tests passed:
zero introduced errors/warnings; eight inherited findings retained because unrelated broad
complexity refactoring is outside this lifetime repair. Scores were advisory.

Core registry still owns runtime disposal, the scheduler still owns elected drains, and XState
still owns durable workflow transitions. The operation helper owns no independent lifecycle.
A never-settling admitted host await can still hold shutdown; no timeout policy was added.
Other untracked asynchronous runtime entry points were not expanded into this task.
The local promise/cursor regressions use existing scripted public-host fixtures; no claim of
new live OpenCode lifecycle qualification is made.

`lz-report-progress` refused this managed review session because it is not an active assigned
worker. Findings and evidence are delivered through the managed integration-review report instead.
