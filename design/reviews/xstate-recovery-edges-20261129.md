# XState recovery edges, 2026-11-29

## Status: implemented

F1 to F9 and the review's B3, H2, H3, H4, M7 and M8 are in main (merge `baafcd4f5`; H4 in
`99840e38b`, with the Tasks adapter it corrects).

| Commit      | Covers                                                                           |
| ----------- | -------------------------------------------------------------------------------- |
| `0092c4779` | F5, F6: refused successors defer and deliver; transferred renewals always finish |
| `c53247ac2` | F1, F3, F4, F7, F8, F9                                                           |
| `fcaefe6fe` | F2: `reconcile` begins uncertain effects again (`uncertain -> intended`)         |
| `50cdbcf0d` | F9: the plan's owner decides, even while the first Architect lives               |
| `0cfe1f566` | B3, H2, H3, M7, M8                                                               |
| `163081c18` | H2 without extra reads on idle plans                                             |
| `99840e38b` | H4: takeover activity follows the plan's owner; the menu opens the exact worker  |

How each recheck item ended:

- **B3.** OpenCode 2.4.2 leaves the directory when its setup command fails, and fails with
  `AppProcessError`, which the adapter did not recognize. It is now typed. The worktree is never
  promoted: while clean, at its base and with no worker session it is removed without force and created
  again, so setup reruns; otherwise it is preserved and held. An absent path is created again.
- **H2.** Any blocked step releases a hold whose named effect has settled, including after a restart.
- **H3.** Native, Git and the filesystem are all read first. A Git worktree at its base is adopted;
  any other entry is preserved and held.
- **H4.** Activity and navigation use the plan's current owner (`task_schedule_plans.owner_session_id`).
- **M7.** A takeover wait no longer depends on unrelated workers. **M8.** Only a missing, archived or
  foreign successor rolls back; a chosen model does not.
- **F2 facts.** In OpenCode `fc31a485`, `Session.create` and `SessionInbox.reconcile` return the existing
  record for a repeated id, so rerunning uses the same ids.

### Tests

| Run                                                                                                                  | Result                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `src/runner` baseline `25004d2fd`                                                                                    | 1194 pass, 15 fail (logs lost in the reboot)                                                                        |
| `src/runner` + `test/plan-workspaces`, composed with main's B1/B2 fixes                                              | 1278 tests, 3 fail, all in that baseline: bounded native fallback, disposed follower Start, reviewed combined merge |
| Final merge: recovery, takeover, renewal, scope, startup, idle, native, retained repair, `src/recovery`, task detail | 291 pass, 0 fail                                                                                                    |
| H4: task detail, Tasks panel                                                                                         | 8 and 19 pass, 0 fail                                                                                               |
| `bun run verify`, server build on the final merge                                                                    | pass                                                                                                                |

- "repairing one parallel branch" failed 3/20 on the baseline, 4/20 on main and 3/20 here; main's sibling
  order fix then removed it.
- Changed assertions: three expected a hold to outlive its settled effect; the abandoned-takeover test
  now covers a plan with no live owner, and a new test covers a replaced owner.
- `test/trajectory-panel/event-names.test.ts` does not finish in 150 s, at `8981c6858` as well. Not run here.

### Remaining

- A process that ends inside native creation, with the directory present and no recorded result, is adopted as
  before. Whether its setup finished is unknown, and a plugin reload cannot tell it from a live setup.
- A tracked or untracked file written by failed setup keeps the worktree held; takeover or cancel are the exits.
- Queue review asks only the first listed plan's owner; another owner waits while that one is busy.
- M3 to M6 of the review are not part of this change.
- Nothing was reloaded or unpaused. At the last read, LZ-306 plan `ee1e4c0d` was blocked at v45 with effect
  `ded1518b` uncertain; it settles as skipped on the first step after activation, keeping attempt `9ffa9743`.

---

## Original audit

**Inspected.** Repair tree `retained-failed-check-merge` at `d19306776` plus the other writer's
uncommitted changes (18 files: retained repair, continuation, `command-pipeline`,
`commands-recovery`, `runtime`, `runtime-helpers`). Main is at `ea4dac450`. These handlers are
identical in both: `effect-reconciliation`, `commands-scope`, `takeover`, `plan-step`,
`attempt-advance`, `architect-renewal`, `recovery-bundle`, `runtime-journal`,
`worker-preparation`, `queue-review`, `startup-settlement`, `native`. Line numbers are from the
repair tree. Only F2 touches a file the other writer has changed (`commands-recovery.ts`).

**Proved** = reproduced with the repo's runtime fixture in a scratch test outside the repo
(`/private/tmp/xstate-audit.CaCv/a.test.ts`, 9 tests). The tests print state, so "9 pass" means
they ran; the outcomes are quoted below. **Source** = read from handlers, not run.

**Main result.** The machines allow the needed exits. The handlers never take them:
`effect.uncertain -> failed|completed` and `renewal.creating|archiving -> deferred|committed`
exist but have no caller on these paths. `lifecycle-dead-ends.test.ts` passes because it checks
edges, not callers.

| #   | Stall                                                                      | Evidence                                | Fix |
| --- | -------------------------------------------------------------------------- | --------------------------------------- | --- |
| F1  | Scope instruction sent to a takeover's virtual session (LZ-306)            | Proved + live DB                        | P0  |
| F2  | Uncertain prompt, session or worktree: every action but cancel is refused  | Proved                                  | P0  |
| F3  | Running plan with an already-uncertain effect stops with no hold or notice | Proved                                  | P0  |
| F4  | Effect settles, but the hold naming it is never released                   | Source                                  | P0  |
| F5  | Renewal successor cannot be created: `creating` forever, notices blocked   | Proved                                  | P1  |
| F6  | Renewal `archiving` with a dead successor or a warm/small predecessor      | Proved                                  | P1  |
| F7  | Takeover `stopping` when its task was accepted meanwhile                   | Stall proved, trigger likely            | P1  |
| F8  | Architect goes idle holding a takeover: nothing wakes it                   | Proved (no notice); cadence from source | P1  |
| F9  | Takeover bound to a retired Architect session instead of the current owner | Source                                  | P2  |

## F1. Scope instruction to a virtual takeover session (LZ-306)

Live record, read-only:

```
TAKEOVER_STARTED   attempt 9ffa9743  session lazers-takeover:b6d3994f...
SCOPE_AMENDED  ->  EFFECT_INTENDED ded1518b  kind scope-instruction  (same attempt)
BLOCKED v45        Recovery uncertain for scope-instruction ded1518b: Schema validation failed
```

- **Cause.** `CommandsScope.intendScopeInstructions` (`commands-scope.ts:248`) selects every
  running attempt, takeovers included. `takeoverAwareHost` (`takeover.ts:220`) wraps `session` and
  `interrupt` but not `updateInstruction`. `native.ts` `updateInstruction` then calls
  `ctx.session.get` with an id that is not a native session id. The stored error text matches
  that call; the exact rejecting schema line is inferred.
- **Next transition today.** Each tick retries, throws, and leaves the effect `uncertain`.
  `commandReconcile` answers `blocked`. `takeover-submit` is accepted, then hits F3.
- **Also.** `UNCONFIRMED_LIVE_ATTEMPTS` (`scope-narrowing/model.ts`) counts a skipped instruction
  as undelivered, so a narrowed takeover task would keep its wider reservation until it ends.

**Fix.**

1. `intendScopeInstructions`: leave out `isTakeoverAttempt` attempts. The Architect doing the work
   is under the same amended scope that verification reads.
2. `reconcileScopeInstruction`: after the ownership check, complete a takeover attempt's effect
   with `{skipped:true, reason:"The Architect holds this attempt; no native worker to instruct"}`.
3. `UNCONFIRMED_LIVE_ATTEMPTS`: exclude takeover attempts.

**Settling the existing effect.** No DB edit, cancel or new command. After the reload the next
step takes fix 2 (`uncertain -> completed`), and F4 moves plan `ee1e4c0d` `blocked -> running`.
Attempt `9ffa9743`, its workspace and the takeover row (`taken-over`) are untouched. Without F4
the plan needs one `reconcile` from its Architect. The project pause does not stop this, because
it gates new dispatch only.

**Test.** Takeover, then `amend-scope`: no instruction effect, plan stays running,
`takeover-submit` is verified and accepted. Second case: seed the legacy uncertain effect and
hold, tick, and expect `completed`/skipped, plan running, same attempt and workspace.

## F2. Uncertain prompt, session or worktree has only `cancel`

```
prompt|create|worktree throws -> effect uncertain, plan blocked; host healthy again, 3 ticks: same
reconcile -> blocked "Uncertain effects require conclusive host/artifact evidence"
retry     -> refused "Reconcile uncertain effects first"
resume    -> refused "Reconcile uncertain effects first"
takeover  -> taken-over; takeover-submit accepted; plan running, task verifying, never verified
```

- **Where.** `reconcileSessionEffect`, `reconcilePromptEffect` and `reconcileWorktreeEffect`
  return `false` when the host says the thing is absent, so `uncertain` never exits.
- **History.** Past plans were held this way by ENOSPC, a failed setup command and an empty error.
  `fedd757f` (setup command) ended cancelled; the ENOSPC and empty-error plans ended integrated,
  and I did not trace how.
- `settle-startup` covers only typed native failures and one legacy receipt. The recovery bundle
  recommends `reconcile`, which cannot work here.
- `reconcilePromptEffect` recognizes two pre-dispatch guards but not the third, `"Retained worker
is not in its assigned worktree; refusing to move it"` (`native.ts:1286`), which also throws
  before sending. (Source.)

**Fix.** Observed absence becomes the exit, through the existing `effect -> failed` edge:

| Kind     | Current fact                                                            | Action                                |
| -------- | ----------------------------------------------------------------------- | ------------------------------------- |
| session  | `host.session(id)` is null (the host contract makes null authoritative) | create the same session id again      |
| prompt   | exact worker session, not busy, no `pendingInput`, message id absent    | existing `PROMPT_NOT_DISPATCHED` path |
| worktree | no native, Git or filesystem candidate                                  | create again at the reserved path     |
| any      | session busy or foreign, or a candidate exists at another commit        | unchanged: stays held                 |

- Add the third guard to the not-dispatched list.
- `RuntimeJournal.effect()` rejects an identical payload unless the kind is rerunnable. Extend its
  existing `:n` run suffix to these kinds once the earlier row is `failed`; keep the refusal while
  it is unresolved.
- `PROMPT_NOT_DISPATCHED` replaces the message id. For a retained repair, check that replacement
  against the other writer's new binding before using it there.
- I could not confirm from the pinned types whether native `prompt` or `create` is idempotent by
  id. The table relies on observation, not on that.
- `startup-recovery.test.ts:995` pins that `settle-startup` refuses untyped failures. That can
  stay true, since this rerun happens in reconciliation. `:1501` pins that an uncertain
  `worktree-recovery` is never replayed; that test conflicts and needs a decision in the fix.

**Test.** Per kind: fail once, recover the host, tick; same attempt reaches `running` with one
worker. Negative: busy session, pending input, foreign session and mismatched candidate send nothing.

## F3. A running plan with an uncertain effect is silent

- **Where.** `PlanStep.step` takes `unresolved[0]` and returns before takeovers, attempts and
  verification (`plan-step.ts:376`). `reconcileEffect` raises a hold only on the first move to
  uncertain. Anything that later sets the plan running (`takeover-submit`, takeover `settle`)
  leaves it running with no work, hold or notice. Proved in F1 and F2.
- The first unresolved effect also starves later ones that could settle.

**Fix.**

1. Reconcile every unresolved effect in the step, not only the first.
2. A takeover supersedes the stopped worker's unresolved dispatch effects (`prompt`, `session`,
   `worktree`, `scope-instruction`) with `supersedeEffect`, in `TakeoverExecution.settle`, when
   the worker was observed quiet. Refuse to take over a workspace that does not exist: today that
   returns `taken-over` (proved, worktree case).
3. If an already-uncertain effect remains on a running plan, call `hold` again. It is a no-op for
   an unchanged reason.

**Test.** Uncertain prompt, takeover, submit: accepted. One unsettleable plus one settleable
effect: the second settles and the plan is held and notified.

## F4. A settled effect leaves its own hold behind

Only `resumeStartupRecovery` releases a hold whose effect settled. For session, prompt and
scope-instruction the plan stays blocked until another `reconcile`; an Architect that reconciled
too early got `blocked`, and nothing tells it the effect settled. For a `preparing` attempt the
next tick is worse: `plan-step.ts:430` cancels the reservation because the plan is blocked with
no completed prompt.

**Fix.** Where an effect settles in `PlanStep.step`: if the plan is blocked, its reason starts
`Recovery uncertain for <kind> <id>:`, and no other non-rerunnable effect is unresolved, move it to
running through the plan machine, record the release, and retick.

**Test.** Extend `runtime-scope.test.ts:103`: plan is running before the `reconcile` (its later
assertions still hold). Session created but response lost: the same attempt continues, not cancelled.

## F5. Renewal stuck in `creating`

`createArchitect` rejecting (model gone) leaves `creating`; `architectRenewalBlocksDelivery` stays
true and each covered plan's step returns at `planRenewal`. Proved over 6 ticks. The predecessor
still owns the plans and is healthy.

**Fix.** In `continueArchitectRenewal`, when create rejects and the read-back is a definite null,
move to `deferred` with the error. A failed lookup stays retryable (test `:1359`). In
`OutcomeDelivery.deliver`, when the renewal ends `deferred`, deliver to the predecessor in that
pass; otherwise it retries every 15 s and the notice never leaves.

**Test.** Create always rejects: renewal deferred, predecessor receives the notice, plan steps.

## F6. Renewal stuck in `archiving`

| Trigger after ownership moved                          | Today                                                        | Fix                                                                                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Successor archived or missing (archived case proved)   | issue every tick, +12 events in 6 ticks                      | predecessor live: `rollbackArchitectRenewal(..., "deferred")`; else `deferred`, and `ensureArchitectOwner` picks an owner |
| Predecessor missing (source)                           | issue every tick                                             | commit: nothing left to archive                                                                                           |
| Predecessor warm, in use, or small (small case proved) | waits for route `fresh`, which a small context never returns | commit without archiving; the successor owns the plans                                                                    |

A failed archive call stays retryable (test `:1408`). `renewalIssue` should also record an
unchanged issue once; repeats currently republish each tick.

**Test.** Each row ends `committed` or `deferred`, delivery is unblocked, plan steps.

## F7. Takeover `stopping` on an accepted task

`settle` throws `A accepted task cannot be taken over`. Every tick repeats it; the only trace is
one `PLAN_STEP_FAILED`, and `finish` never runs. I forced the accepted state in the fixture. The
likely trigger is a `verify()` already awaiting a check when the takeover starts, since
`verificationCurrentGuard` does not look at takeovers, or `verify-retained` during the window.

**Fix.** In `stop`, if the task is `accepted` or `incorporated`, move the takeover to `cancelled`
(existing edge) with `TAKEOVER_CANCELLED`. `result()` must say the task was already accepted; its
text now always says "cancelled with its plan".

**Test.** Task accepted while `stopping`: takeover cancelled, plan finishes.

## F8. An idle Architect holding a takeover is never woken

Attempt and plan stay `running`. The detector skips takeovers (`detector.ts:403`), the recovery
bundle has no item for a running plan (`planKinds`), and queue review lists a running plan only
when another task waits. `holdAbandonedTakeover` checks archived or missing only. Proved: Architect
turn failed and idle, 8 ticks, no new notice. Not checked: two hours of staleness, where source says
the bundle still excludes it.

**Fix.** Return the existing queue wait from `PlanStep.step` for a running takeover attempt.
`requestQueueReview` already applies its cadence, skips a busy Architect or one with a pending
question, and honors pauses. No new timer or limit. LZ-293 (`ba47071d`) already gets these reviews
because other plans wait on its reservation; a lone takeover plan does not.

**Test.** Idle Architect with a lone takeover gets one review per existing cadence; none while it
is busy, has a form open, or the project is paused.

## F9. Takeover follows the original session, not the current owner

`holdAbandonedTakeover` reads `policy.takeover.architectSessionID`. An Architect renewal archives
that session and transfers the plan, so the next tick holds the plan as abandoned although its
current owner is live. It is recoverable through `takeover-submit`, so this is a needless stop
rather than a dead end. Plan `ee1e4c0d` was last routed `fresh`/`cold-large`, so LZ-306 may meet it.

**Fix.** Check `plan.owner`; hold only when no valid Architect owns the plan.
**Test.** Renew during a takeover: no hold, and the successor submits. Update test `:423`.

## Checked: already has a working path

| Suspicion                                               | Why it recovers                                                     |
| ------------------------------------------------------- | ------------------------------------------------------------------- |
| Uncertain `verify:`, `graph-verify:`, `mechanical-fix`  | superseded and rerun in `reconcileEffect`                           |
| `cancelling` with stuck effects or a busy worker        | bounded wait, then superseded; approvals wait for the user          |
| Old worker's pending scope instruction after a takeover | skipped: attempt no longer executing                                |
| Interrupted, stalled or stranded-input worker           | auto-resume, interrupt or inbox cancel, then an actionable hold     |
| Takeover notice lost across a reload                    | window ends in `stopping`; tests `84e85b0f-1`, `:164`               |
| Takeover verification failed                            | back to the same attempt, `takeover-submit` advertised              |
| Held plan, unanswered notice                            | queue review cadence and recovery bundle repeat it                  |
| `held` worktree removal rejecting `uncertain`           | cleanup moves `held -> intended` before removal                     |
| Five uncertain `worktree-remove` rows                   | on cancelled plans, preserving unmerged or dirty work               |
| `adoption.held`                                         | not active, so it does not block the step; a new adoption can start |
| "No live LAZERS location" step failures                 | transient boot or reload; retried each tick                         |

Likely, not fixed here: any other persistent throw in a step leaves one `PLAN_STEP_FAILED` and no
notice. F7 is the only concrete case found, so I propose no general mechanism.

## Order to apply

1. F1, F4, F3: clears LZ-306 and the silent running state.
2. F2, after the other writer's `commands-recovery.ts` lands.
3. F7, F8, F9 (takeover), then F5, F6 (renewal).

No step adds a proof, fingerprint, limit or task. Busy and foreign-assignment refusals stay. Not
run in this phase: the repo test suite, typecheck, and any check against the live service.
