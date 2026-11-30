# Plan work / scheduler hardening review (2026-11-29)

Read-only review of the uncommitted diff on `a6e5ba5be`. No repository edit, commit, server, live DB or worker access.

**The tree moved during the review.** `plan-machine.ts`, `plan-step.ts` and both new tests were edited 21:43-21:47, and
`startup-recovery.test.ts`, `design/runtime-state-machines.md` and `design/reviews/scheduler-hardening-20261130.md`
appeared. All results below are from this revision, unchanged before and after the final probe run:

```
108bc639 plan-machine.ts   f7bac55c plan-step.ts   89e67311 plan-finish.ts   fbdc255d lifecycle-machines.ts
893f883c plan-work.test.ts   1de7fd12 plan-work-runtime.test.ts
```

Labels: **[probe]** reproduced; **[read]** from code only. **new** = introduced or newly reachable with this diff;
**old** = already present, inside the stated goal.

## Verdict

Not ready to integrate. The isolated happy path works. Five High defects remain: D1 lands cancelled work in shared mode,
D2-D4 apply a stale decision over a newer command, D5 skips the decision.

| Goal                                                                  | Result                                                                                |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Plan machine owns ordered work decisions                              | Partly. Owns the last `if` chain of `step`; not the state it runs in, nor application |
| Cancelled task cannot block independent work                          | Yes for isolated; a _failed_ task still cannot be cancelled (D13)                     |
| Cancelled artifacts excluded from combined verification               | Isolated yes. **Shared no (D1)**                                                      |
| Only the cancelled task's hold clears; pause and other decisions kept | Yes. Now a prefix match, see "Hold release"                                           |
| All-cancelled plan follows existing cancellation                      | Yes alone; **not behind `afterPlans` (D5)**; races D2, D3                             |
| Fallback waits reach queue review                                     | Yes; also one premature review (D10)                                                  |
| Finish, integration, cleanup                                          | Review/landing scope is right; D6, D8, D9                                             |

## Real ownership or indirection?

Real: the four terminal/settled predicates in `step` became one ordered guard list, and the persisted machine is the same
object. `RECONCILE_WORK` is guarded by the persisted state.

Still indirection: `planWorkDecision` hard-codes `resolveState({value: "running"})`, so the plan's actual state never
constrains the choice (D4). `EVALUATE_WORK` has no target; it is an `if` chain in an `assign`. `reconcilePlanWork` then
asks `lz_runner_transition` for `running`, an unguarded edge, so the guard is advisory.

Still competing, outside the machine:

| Site                                       | Own rule                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------- |
| `PlanStep.step` prerequisite return        | returns before the machine is asked (D5)                                  |
| `PlanFinish.prepareFinishInputs`           | own missing-artifact hold (D6)                                            |
| `RunnerStore.runnablePlans` `queueRank`    | "finishing" = every node `accepted`; a cancelled sibling loses rank 1     |
| `OutcomeDelivery.currentRows`              | redundant `task-accepted` notice suppressed only if every node `accepted` |
| `AdoptionPreparation`, `AdoptionExecution` | every other node accepted (D9)                                            |

Smallest correction: export one `planWorkSettled(nodes)` / `remainingIntegrationOrder` and use it in these sites (`queueRank`
needs the same SQL: `n.state NOT IN ('accepted','incorporated','cancelled')`, plus at least one accepted).

## High

### D1. Shared mode lands the cancelled task's commit - new reachability [probe]

Shared tasks a, b. a commits, is cancelled; b runs and is accepted.

```
nodes: cancelled, accepted   plan: accepted
git ls-tree plan.artifact  ->  a.txt  b.txt  seed.txt
```

`sourceBaseline` starts b at `home.head`, which already contains a's commit. `remainingIntegrationOrder` removes a's
_entry_, not its _ancestry_. Previously the plan blocked on the cancelled node; now it finishes and can be integrated.
Uncommitted leftovers in the shared home are a separate risk I did not run.

Smallest correction: when a cancelled attempt ran in the plan home and its commits are in the home head, do not dispatch or
finish on that head silently. Give the Architect the existing hold naming the task and commits. Do not reset the user's
checkout. If policy is "the Architect accepts what is in the home", record those commits in `PLAN_ACCEPTED` and stop claiming
exclusion for shared mode. This is a product decision.

### D2. All-cancelled decision overrides a newer retry - new [probe]

`nodes` is read, then `cancelRunnerQueue` is awaited, then `this.command({action:"cancel"})` re-reads the plan and cancels
whatever is there. A `retry` of the unstarted task at that await succeeded (`UNSTARTED_TASK_REQUEUED` = 1), then the plan was
cancelled with "Every task in this plan was cancelled". `PlanMovedDuringCommand` does not help: it retries the stale
request.

### D3. The runtime command takes ownership back - new [probe]

The step passes a captured `plan.owner`. `admitCommandPlan` treats the caller as a live commanding Architect and adopts it:

```
OWNER_REASSIGNED owner -> owner2
OWNER_ADOPTED    owner2 -> owner    "command-from-live-architect"
CANCEL_REQUESTED caller: owner
```

It also records a runtime decision as the Architect's. And it needs a live Architect: an absent owner with contact paused
makes the command throw; `reconcilePlan` records the failure once and the plan stays `running` [read].

### D4. A stale `blocked` decision undoes a plan cancellation - old race, new code claims to own it [probe]

A whole-plan `cancel` at the same await, then `hold(plan, "Task ...: exit 7")`. `cancelling -> blocked` is a legal edge:
`CANCEL_REQUESTED` then `BLOCKED`; final state `blocked`. The cancellation is lost.

### Correction for D2, D3, D4 and D6: decide and apply against the same facts

Recompute after the awaits, pass the real state, and apply in one fenced transaction. A moved plan reruns the step; it is
never held.

```ts
// EVALUATE_WORK exists only in `running`: any other state yields undefined.
planWorkDecision(state: PlanLifecycleState, work): PlanWorkDecision | undefined

// with the nodes read:            observedVersion = store.plan(plan.id)!.version
// after cancelRunnerQueue:
store.fenced(owner, fence, (db) => {
  const current = store.plan(plan.id)!
  if (current.version !== observedVersion) return requestRetick()
  // blocked -> hold(current, ...);  cancel -> the body of commandCancel(db, ...), caller "runtime"
})
```

Reuse `commandCancel`'s transaction body; do not go through `runCommand` with a borrowed Architect identity.
Wake the scheduler after the cancel commits, as `commandWakesScheduler` does today.

### D5. All-cancelled plan behind `afterPlans` stays `running` - new gap [probe]

`step` returns at `prerequisites.length && !prerequisiteBaseline` before the decision. With every task cancelled there is no
queued node, so it returns `undefined`: no cancel and no queue review until the prerequisite lands, if it ever does.
Result: child plan `running`, its only node `cancelled`.

Smallest correction: evaluate the all-cancelled case before the prerequisite return, after
`reconcileCancelledDependencies`. No attempt may be outstanding.

## Medium

**D6. Requeue between decision and finish makes a false hold - new [probe].** Retry of the unstarted cancelled task at the
await: node `ready`, plan `blocked`, "An accepted task artifact is missing from the integration order". `startFinish`
recomputes the order with fresh nodes but holds instead of returning. Fix: the version check above; also have `startFinish`
return when any node is no longer settled. Later races are covered: `acceptedNodesCurrent` checks the version.

**D7. A cancelled task that had an attempt cannot be retried - new [probe].** In a running plan both `retry` and `resume`
fail ("Only an exhausted or cancelled, stopped attempt can resume"); after acceptance `retry` is unavailable. Formerly the
plan ended `blocked` on that task, where retry was legal [read]. The unstarted path already allows `running`. Fix: in
`commandResumeOrRetry`, allow plan `running` when both node and latest attempt are `cancelled`; or declare task cancel final
and stop advertising `RETRY`. Product decision.

**D8. One retained cancelled worktree stops all cleanup - old loop, now a normal outcome [probe].** `cleanupWorktrees`
returns on the first failure. After landing b and c with cancelled a kept: plan `cleanup-blocked`, and **all three** worktrees
still exist, including the two landed ones. Integration itself stands and `afterPlans` accepts `cleanup-blocked` [read], but
the Architect is asked again each review interval, and `cancel` is not legal from `cleanup-blocked`. Fix: record the failure, continue the
loop, and settle the plan after it. The new test asserts only the cancelled worktree, so it passes with the leak.

**D9. Adoption rejects a cancelled sibling - [read].** `AdoptionPreparation` ("All other plan tasks must be accepted") and
`AdoptionExecution.validateAdoption`, each twice (node check and `integrationOrder.map`). Such a plan cannot use
`adopt-descendant`. Fix: skip cancelled nodes and use `remainingIntegrationOrder` in all four.

**D10. Premature Architect review on prerequisite cancel - new [probe].**
`TASK_CANCEL_SETTLED > QUEUE_REVIEW_REQUESTED > DELIVERED > DEPENDENCY_EDGE_DROPPED > DISPATCH`. The cancel settles after
this step's edge reconciliation, so the successor still looks blocked. Fix: after active attempts advance, if a task cancel settled,
`requestRetick()` and return, or reconcile edges again. The new test uses `drive(4)`, which hides it.

**D11. Cancelling a middle task drops a transitive prerequisite - old [probe].** a -> b -> c, cancel b: the a -> b edge stays,
b -> c is removed, and c runs **concurrently with a**. c is not independent of a. Fix in `reconcileCancelledDependencies`: replace
b -> c with a -> c (inherit b's uncancelled prerequisites) in both the body and `runner_dependencies`.

**D12. Competing predicates** in `queueRank` and `OutcomeDelivery` - see the table above [read].

**D13. A failed task cannot be cancelled - old [probe].** `requestTaskCancel` rejects `failed`/`exhausted` and the task machine has
no `CANCEL` edge there, so a plan held on a failed verification stays held whatever the Architect wants dropped. Their holds
are the bare reason, so `RECONCILE_WORK` would not match them either. Decide whether "cancelled" should cover failed work.

## Checked and sound

- **Hold release.** Was exact at the start of the review; now any `Task <id>: ...` hold of a currently cancelled task. Only
  `PlanStep` writes that form, IDs are UUIDs, and `CANCEL` clears the node reason, so the prefix also fixes the blocked-node
  case (probe: "Task X: needs input" released). Wider than the requested "exact"; update the wording. It is
  a string contract: share one `taskHoldReason(id, reason)` with `terminal-worker-hold.ts` and
  `retained-verification-execution.ts`. The release event records neither the old reason nor the task: add both.
- Dispatch pause survives release and restart; `blocked` while paused does not redispatch.
- `integrationScope` and landing participants use accepted nodes only, so the Auditor review excludes cancelled tasks.
- All-cancelled keeps the dirty/unmerged worktree: plan `cancelled`, workspace present (probe).
- Plan checks and acceptance are not rewritten. A plan check that needs the cancelled task's output will hold: correct.
- Reservations before failure delays the failed-task hold until the reservation clears. Deliberate and tested.
- Plan-state names and edges are unchanged; no schema change.

## Test gaps

`plan-work.test.ts` checks the table against itself: the generated paths feed one hand-written fact set per decision, from a
hard-coded `running` state. It cannot find ordering races or wrong application.

| Add                                                                           | Covers                                                                                                                          |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| shared home, committed then cancelled task; assert files in `plan.artifact`   | D1                                                                                                                              |
| retry, reassign and plan cancel injected at `cancelRunnerQueue`               | D2, D3, D4, D6                                                                                                                  |
| all cancelled, `afterPlans` unmet; also owner absent with contact paused      | D5, D3                                                                                                                          |
| every plan state other than `running` yields no decision                      | D4                                                                                                                              |
| cancelled task with an attempt: retry while siblings run and after acceptance | D7                                                                                                                              |
| survivors' worktrees removed when a cancelled one is kept                     | D8                                                                                                                              |
| adoption with a cancelled sibling                                             | D9                                                                                                                              |
| no `QUEUE_REVIEW_REQUESTED` between settle and edge drop                      | D10                                                                                                                             |
| three-task chain, cancel the middle                                           | D11                                                                                                                             |
| cleanup retry after a kept worktree is removed by hand                        | not proven: the fixture has no `retireWorktreeLocation`, so its result ("cleanup effect changed") says nothing about production |

## Evidence

Run with `/Users/tjw/.bun/bin/bun test --timeout 120000 <file>`, all passing:
`plan-work` 5, `plan-work-runtime` 4, `task-cancel` 6, `lifecycle-dead-ends` 5, `runtime-dependencies` 14,
`runtime-queue-owners` 9, `runtime-architect-follow-through` 2. `lifecycle-machines` 5 passed before the mid-review edits
and was not rerun. No broad suite, typecheck, lint or live exercise.

Probes: `/private/tmp/lz-plan-work-probe/{probe,p11,p13}.test.ts`, using the repository fixture in its own temporary
directories. They print observations and assert nothing, so their "pass" means only that they ran. P2, P3, P4 and P7 inject
the competing command at a real await; D4's failed node was set directly in the fixture DB.

## Order

1. D2-D4, D6: real state plus one fenced apply. 2. D5. 3. D1 (needs a decision). 4. D8, D10. 5. D9, D12. 6. D7, D13 (decisions), D11.
