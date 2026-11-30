# Plan work follow-up review (2026-11-29)

Read-only. No repository edit, commit, server, live DB or worker access. Production files moved once more during this
review (`plan-machine.ts`, 21:59). Final probe runs and the three `plan-work*` suites were made on one revision: combined hash of all changed `src` files
`358c6091` before and after (`plan-machine.ts` `fc72abca`, `plan-step.ts` `2d6a5876`, `worktree-cleanup.ts` `3e436475`).

Labels: **[probe]** reproduced, **[read]** code only. **new** = caused or made reachable by this change, **old** = earlier, in scope.

## Verdict

Not ready to activate, apart from D1. The step's decision is now sound. Six High (N1-N6) and three Medium (N7-N9) defects
remain. Most come from the surrounding changes (edges, cleanup loop, `cleanup-blocked` cancel, accepted retry), not from the machine.

| Earlier           | Now                                                                                                                                                                                                              |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1 shared commits | Open, still reproduces (`a.txt` in `plan.artifact`). Awaiting the user                                                                                                                                           |
| D2, D3, D5        | Closed. `blocked` plans with every task cancelled now cancel too, whatever the hold; reasonable, since no work is left to decide. Automatic cancel runs before any later await, re-reads facts, caller `runtime` |
| D4                | Closed in `step`; same overwrite remains in finish and dispatch (N5)                                                                                                                                             |
| D6                | Closed. Requeue at the await leads to a running plan, no false hold                                                                                                                                              |
| D7                | Partly: N4 and N7                                                                                                                                                                                                |
| D8                | Partly: survivors are removed, but N1, N6                                                                                                                                                                        |
| D9                | Closed by reading; a cancelled-sibling adoption test was being added, I did not run it                                                                                                                           |
| D10               | Closed: edges reconcile after attempt advancement; the decision follows                                                                                                                                          |
| D11               | Closed, with a new regression (N3)                                                                                                                                                                               |
| D12               | Closed by reading                                                                                                                                                                                                |
| D13               | Cancel is legal, but its hold stays (N2)                                                                                                                                                                         |

## High

### N1. Two kept worktrees notify the Architect on every cleanup pass - new [probe]

`recordCleanupFailure` writes the plan reason per worktree and treats a changed reason as a new block. With the loop continuing,
two different reasons alternate:

```
pass            1   2   3   4
CLEANUP_BLOCKED 2   4   6   8
notices         2   4   6   8
plan version   18  20  22  24
```

A pass is due once `WORKTREE_CLEANUP_FALLBACK_MS` (60 s) has elapsed. Smallest correction: the loop keeps recording each effect's receipt;
write the plan reason, transition and notice **once after the loop**, from all current failures in stable order. Same for
cancellation mode, whose reason and `CANCELLATION_CLEANUP_HELD` alternate too [read].

### N2. Cancelling a failed task leaves its plan held - new reachability [probe]

`failAttempt` holds with the bare reason ("Verification content exited with code 7"); `cancelledTaskHold` matches only
`Task <id>: `. With a sibling present, the plan is still `blocked` after 20 passes; a third, independent task stays `queued`.
The new test uses one task, so it passes through the all-cancelled cancellation and never meets this.

Smallest correction, in `requestTaskCancel`'s transaction, before `CANCEL` clears the node reason: if the plan is blocked and
`plan.reason` equals this node's reason, release it through the plan machine. Those are current facts; no receipt is needed.

### N3. Cancel then retry loses a task's own prerequisite - new [probe]

a -> b, cancel queued b, retry b: the a -> b edge is deleted (0 edges) and b runs **at the same time as a**. `taskEdges` and
`withoutCancelledDependencies` now also drop edges whose _successor_ is cancelled. Formerly only cancelled prerequisites were dropped.

Smallest correction: rewrite only edges whose **prerequisite** is cancelled; keep edges into a cancelled task. They block nothing while it
is cancelled, still supply the inherited a -> c edge, and are right if it returns. This also stops a "dependency-dropped" notice when no
dependent lost anything.

### N4. Retry after acceptance keeps the old combined artifact - new [probe]

`accepted -> running` leaves `plan.artifact` set. If the new combined check fails, the plan is `blocked` with the old artifact and plan
`resume` throws "requires a blocked, unaccepted plan". The same held check without an earlier acceptance resumes normally (control run).
`takeover-submit` reopening, interrupted continuation, and terminal holds also require a null artifact [read].

Smallest correction: `artifact=NULL` in that transition, as `commandTakeoverSubmit` already does.

### N5. Finish and dispatch holds still overwrite a newer plan cancellation - old [probe]

Cancel during `missingEvidence`: `CANCEL_REQUESTED`, then `BLOCKED`, final state `blocked`. Cancel during a dispatch that then throws:
the same; that plan only recovered because all its tasks were cancelled, and the recorded reason became the runtime's, not the
Architect's. `dispatchCandidate` checks only `state !== "blocked"`.

Smallest correction, at the single writer: `RuntimeJournal.hold` returns without writing when the **current** state is `cancelling` or
`cancelled`. `RuntimeJournal.uncertain` already declines in those states. This also covers holds not probed. Do not add a version check at each call.

### N6. Cancelling a landed `cleanup-blocked` plan reports landed work as cancelled - new [probe]

`cancel` is now legal from `cleanup-blocked`. After landing b: parent `cancelled`, `main` still has `b.txt`, and the dependent's `afterPlans`
became `[]`. `CANCEL_REQUESTED` also invalidates the integration proof (`invalidation_id`), and `rankOf` shows the plan's
tasks as cancelled [read]. It does not help either: cancellation cleanup runs the same unmerged-commit check.

My first report mentioned that cancel was illegal there; that was context, not a request. Correction: revert the `PLAN_COMMANDS.cancel`
entry and its test expectations, and drop `cancel` from the `CLEANUP_BLOCKED` notice's `allowedActions`, which already advertised it.

## Medium

### N7. Two cancelled shapes still cannot be retried - new claim, incomplete [probe]

- Failed, then cancelled: node `cancelled`, attempt `failed`. Retry in a running plan throws. Accept `failed` and `exhausted` attempts beside a
  cancelled node in the new clause, or move the attempt to `cancelled` with the node.
- Unstarted, cancelled, plan accepted: the command table allows `retry`, then `commandRequeueUnstartedTask` refuses. Allow `accepted` and clear the artifact.

### N8. The cleanup due check still assumes cleanup stops at the first worktree - new mismatch [probe]

`worktreeCleanupFactsChanged` ends with `return false` at the first worktree not yet due ("the ones after it cannot be due yet").
Given a changed signal on the last worktree it answered `false`; given that worktree alone, `true`. So a cleared live blocker on a later
worktree misses its 5 s retry and waits up to the first one's 60 s. Correction: `continue`, and delete the comment.

### N9. The loop goes on after the plan moved away - new extension of an old fault [probe]

If a failure arrives because the plan left cleanup, `recordCleanupFailure` abandons that effect, but the loop then creates another
`worktree-remove` effect for the next workspace and abandons it too: 2 `failed` effects. Every later cleanup of that plan then throws "Native cleanup effect
changed before uncertainty was recorded" (`PLAN_CLEANUP_FAILED`), since a `failed` effect is reused but cannot be recorded. The first one is an old fault; the loop
multiplies it. Correction: `if (!cleanupCurrent()) return` after the `catch` body, and ignore `failed` removals when choosing `previous`,
so a new one is created.

## Are late decisions fenced enough?

Yes for `PlanStep`, with N5 fixed.

| Decision                   | Protection                                                                | Result                                                                      |
| -------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| dispatch                   | `fencedAtomic`: state, pause, revision, body, node                        | sufficient                                                                  |
| cancel                     | re-reads nodes, attempts, state in one fenced transaction                 | sufficient; a forced failure on its last write rolled the whole cancel back |
| blocked                    | version and state rechecked inside the fence                              | sufficient in `step`                                                        |
| finish                     | version and settled decision rechecked; `acceptedInputsCurrent` at accept | accept sufficient; its **holds** are not (N5)                               |
| active, reservations, wait | advisory returns; queue review re-reads current state                     | sufficient                                                                  |

I suspected `fenced` (a `read`) was not atomic. It is a deferred transaction and rolls back; no change is needed. Version-triggered
reticks do not loop: a waiting plan had 0 reticks and no version change over 4 passes.

## Proportionality

Reasonable. The machine stays 200 lines, no new table, timer, state or receipt check. `PlanFinish` asking the machine again is
justified. The cancel-only `cleanup-blocked` change is not (N6).

## Missing assertions

| Add                                                                                           | For    |
| --------------------------------------------------------------------------------------------- | ------ |
| two kept worktrees, several due passes: one notice                                            | N1     |
| failed task cancelled **with** an independent sibling that then dispatches                    | N2     |
| cancel and retry b in a -> b while a runs                                                     | N3     |
| accepted, retry, failing combined check, `resume`                                             | N4     |
| plan cancel inside `missingEvidence`, and inside a failing dispatch with a second task active | N5     |
| landed plan stays landed; dependent keeps `afterPlans`                                        | N6     |
| later worktree due first; plan moves mid-loop                                                 | N8, N9 |

"emits no premature queue review" asserts edges and attempts only: count `QUEUE_REVIEW_REQUESTED`.

## Evidence

Passing: `plan-work` 5, `plan-work-runtime` 4, `plan-work-races` 10 (all rerun on the final revision); `plan-commands` 4, `task-cancel` 6, `machine` 3,
`lifecycle-dead-ends` 5, `lifecycle-machines` 5, `runtime-cleanup` 22, `runtime-dependencies` 14, `hold-actions` 5 (run before or as
`plan-machine.ts` changed; not rerun).

Failing, **also failing on a clean `git archive HEAD`**: `cleanup-convergence` 2, `cleanup/runtime` 1, `failed-resume` 3, all
`no such table: runner_integration_reviews` in both trees. Not caused by this change, but they are exactly the cleanup and retry
suites it touches, so they currently protect nothing here. Give those fixtures the same schema install and rerun.

No broad suite, typecheck, lint or live exercise. Probes print observations and assert nothing:
`/private/tmp/lz-plan-work-probe/{follow,f4,probe}.test.ts`; clean HEAD copy in `base/`. N5 injects at private runtime methods;
N8 passes altered facts to the real function; N9 makes the fixture's worktree listing fail once.

## Order

N6 (revert), N3, N4, N1, N9, N8, N5, N2, N7; then the three suites above; then D1.
