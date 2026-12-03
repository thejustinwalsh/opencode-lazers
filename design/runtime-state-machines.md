# Runner state machines and recovery

`src/runner/lifecycle-machines.ts:lifecycleMachines` is the shared XState registry.
It contains the existing task, dispatch-control, project/global dispatch-pause and Architect-source machines and
the persisted runner lifecycle machines below. State values remain compatible
with existing records. No task snapshots or attempt history are replaced.

The routed completion machine in `src/runner/routed-completion.ts` joins mechanical acceptance to the role’s self-evaluation. To follow a task through its phase and end tool while it runs, start the [live Stately Inspector](../docs/how-to/xstate-inspector.md).

## Task phase dispatch

Each state in the XState task phase machine labels its next action with a tag. The scheduler reads the persisted phase and its operation on initial dispatch and after restart. The worker's attempt holds its frozen agent, native input and worktree. Each row below names what causes the next scheduler pass to make progress.

| Phase                                       | Next action                                                                                                       | Wake                                                                                 |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `available`                                 | Admit an eligible queued task. Use its node's `workerAgent`, then the plan default, then Implementor.             | Dependency settlement, capacity release, resume or startup                           |
| `assigned`                                  | Place the bound worker and admit its reserved input once.                                                         | Capacity, placement, native acknowledgement or reconciliation                        |
| `implementation`                            | Observe the assigned worker, including an Auditor or project agent. A takeover observes its bound Architect.      | Native settlement, outstanding approvals or background completion, or reconciliation |
| `checks`                                    | Runtime verifies the candidate after the worker hands back the turn. An actionable failure returns to `assigned`. | Check receipt, feedback, or startup                                                  |
| `auditAssigned`, `audit`                    | Prepare the managed integration Auditor and observe its round.                                                    | Capacity, report, native settlement or reconciliation                                |
| `settling`, `retiring`                      | Observe the exact review session until its turn and background work settle.                                       | Native activity or reconciliation                                                    |
| `auditWaiting`, `decision`                  | Address the recorded Architect for review recovery or landing.                                                    | Durable review notice and Architect command                                          |
| `verification`, `combinedChecks`, `cleanup` | Advance the operation holding the task. Retained verification releases or restores its prior assignment.          | Check or cleanup settlement, changed resource facts or explicit recovery             |

New managed worker sessions have no native parent. LAZERS delivers the next turn through the task assignment. Existing native sessions keep their topology and completion contract across upgrade. A plan-wide hold with an actionable decision still uses its recorded plan Architect. Automatic worker-account requests and hour-based Architect notices drain for workers admitted under the legacy contract.

## Managed task completion

A dispatched native task freezes its role's tool in the attempt policy. The `completion` XState machine joins two facts for one assignment and one native input. The host supplies the assistant message ID for the tool call. The runtime resolves it within that input's actual message range. Each result row preserves the agent's authored evidence and self-evaluation.

```mermaid
stateDiagram-v2
  [*] --> awaiting
  awaiting --> checking: CHECK
  checking --> rejected: FAIL
  rejected --> checking: CHECK
  checking --> submitted: PASS
  submitted --> checking: revised submission
  submitted --> complete: exact native input settles
  complete --> [*]
```

The role’s completion tool starts scoped preparation and the task’s checks. Its call stays open until the runtime returns a verdict. The first actionable failure goes directly to the agent, which can edit and resubmit on the same native input. A pass stores the reviewed candidate and the acceptance outcome. After that input settles and background work, forms and permissions clear, the scheduler publishes the outcome. Changed work needs another submission. Service restart reuses the durable verdict and receipts.

The next contract adds an explicit packet request after mechanical success and a shared failure counter. See the [proposed completion machine](phase-execution-delivery.md#routed-completion-state-machine).

The pre-idle hook checks for a missing submission. It and the startup reconciler share a single reminder reservation for that worker. A second omission gives the bound Architect a recovery decision. A native restart notice has its own input ID and must submit its own result. Earlier admitted attempts keep their frozen policy. Generation 30 workers receive checks after settlement.

The integration-review Auditor uses the same submit, correct and settle protocol with its typed report. The report tool validates the candidate, findings and check coverage. Incomplete native reports retain the Auditor assignment and return feedback immediately. A valid open finding blocks landing and reaches the Architect after settlement. It can report again on a native restart input belonging to its round. The scheduler releases the landing decision only when that report's own input completes successfully. A lost or interrupted round preserves the report and exposes the resume action.

## Runtime lifecycle registry

| Domain                | XState definition             | Persisted update path                                     | Recovery / completion                                                                                                                                                                                                                                      |
| --------------------- | ----------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Task                  | `taskMachine`                 | `RunnerStore.move()`                                      | Reconcile, resume, retry, retained repair/acceptance, cancellation or incorporation                                                                                                                                                                        |
| Plan                  | `planMachine`                 | `lz_runner_transition('plan', state, event)`              | Submit admits; Architect commands (proceed, retry, reconcile, cancel); cleanup probes; integration or cancellation                                                                                                                                         |
| Attempt               | `attemptMachine`              | `lz_runner_transition('attempt', state, event)`           | Resume/retry; cancellation preserves the previous attempt and checkout                                                                                                                                                                                     |
| Effect                | `effectMachine`               | `lz_runner_transition('effect', state, event)`            | Reconcile a native receipt, or record conclusive failure; never replay an unknown prompt, session or worktree effect. A verification effect with no receipt is superseded (`failed`) and its check re-runs                                                 |
| Dispatch              | `dispatchControlMachine`      | `RunnerStore.setDispatchPause()`                          | Explicit unpause or recorded integration conditions                                                                                                                                                                                                        |
| Project/global pause  | `dispatchPauseMachine`        | `setPause()` (`lazers_dispatch_pause`)                    | Explicit unpause by the owner; a paused scope holds new dispatch only                                                                                                                                                                                      |
| Architect source      | `architectSourceMachine`      | `architectSourceTransition()`                             | Prepare, activate or retire                                                                                                                                                                                                                                |
| Architect renewal     | `renewalMachine`              | `lz_runner_transition('renewal', state, event)`           | Continue creation/archive, recover input, roll back or defer; retry deferred creation                                                                                                                                                                      |
| Outcome delivery      | `outboxMachine`               | `lz_runner_transition('outbox', state, event)`            | Pending until in the Architect inbox, then delivered or superseded; one coalesced notice per session replaces queued ones via inbox cancel                                                                                                                 |
| Descendant adoption   | `adoptionMachine`             | `lz_runner_transition('adoption', state, event)`          | Revalidate checks, accept or cancel a held operation                                                                                                                                                                                                       |
| Retained verification | `retainedVerificationMachine` | `lz_runner_transition('retained', state, event)`          | Run the task checks on the given commit, then pass or fail; a plan cancellation cancels a live call. A failed call is re-run by a new `verify-retained`                                                                                                    |
| Verification resource | `verificationResourceMachine` | `lz_runner_transition('resource', state, event)`          | Confirm native creation/removal; re-observe uncertain resources                                                                                                                                                                                            |
| Verification check    | `verificationCheckMachine`    | `lz_runner_transition('check', state, event)`             | Resolve intended/uncertain execution from its bound receipt                                                                                                                                                                                                |
| Check cleanup         | `verificationCleanupMachine`  | `lz_runner_transition('cleanup', cleanup_state, event)`   | Retry failed cleanup; record confirmed completion separately from check success                                                                                                                                                                            |
| Architect takeover    | `takeoverMachine`             | `lz_runner_transition('takeover', state, event)`          | Notify the worker, wait for its handoff, stop it, open the Architect's attempt; a plan cancellation cancels an open one                                                                                                                                    |
| Integration review    | `integrationReviewMachine`    | `lz_runner_transition('integrationReview', state, event)` | Run Auditor rounds on ticks to a typed report or a stop; a landing, a changed candidate or a plan cancellation settles it                                                                                                                                  |
| Agent admission       | `capacityMachine`             | `lz_runner_transition('capacity', state, event)`          | Queued until under the Projects `limit` and first in order; released when execution becomes idle or waits for input; the same worker queues again before its next primary request; background work retains its slot; stopped owners cancel queued requests |

`lifecycleTransition()` resolves the persisted row state through XState and uses
`current.can()` and XState's pure `transition()` before returning the next state.
The SQLite bridge evaluates against the row being updated inside the existing
transaction. Existing owner/version/attempt/resource predicates remain in their
handlers. `registerLifecycleTransitions()` installs the bridge once per connection;
`RunnerStore.atomic()` reinstalls it after a closed connection reopens.
`validateRetainedLifecycles()` also validates workspace and operation-cleanup
fields before saving the retained operation payload. Retained
verification's standalone store also registers it through its schema entry point.

Acceptance is verification checks plus the Architect's review and integrate
decision. There is no human-evidence gate: no `human-evidence` command, no
`waiting-human` adoption or retained state, and `kind: "human"` evidence in a
stored task is read and dropped.

Initial inserts use each machine's declared initial state. Native observations
such as `ArchitectSourceResult.state` describe OpenCode results; they are not
runner transition authority. `verificationCheckMachine` permits a previously
completed command to become uncertain when subprocess settlement changes;
command results and cleanup are retained separately. There is no
`retry-authorized` check state: a check is re-run by a new retained verification.

For a failed authored task check, the runtime records `CHECK_FEEDBACK` from verifying to running. For an inline completion call, the tool returns feedback on the current input. An older admitted worker keeps its reserved feedback prompt and restart reconciliation. A passing check advances to the next check. The first failure returns immediately, before later checks or the task’s WASM scan. Explicit task limits still apply. Previously queued repairs continue through their recorded dispatch or retained-recovery path.

Run `bun scripts/inspect-state-machines.ts` to print a statechart for every registered machine and compare transitions before and after restoring snapshots.

## Plan work decisions

`planMachine` (`src/runner/plan-machine.ts`) also evaluates `EVALUATE_WORK` against
observed nodes, selected candidates, outstanding attempts, reservations and dispatch
pause. Its ordered guards choose dispatch, active work, reservation wait, failed-task
review, all-cancelled plan cancellation, combined verification, or a named wait.
`PlanStep.step` executes this decision through the existing capacity, effect,
verification and Architect paths. The decision is transient; persisted lifecycle
states, task history and the database format do not change.

Cancelled nodes do not block their siblings. `remainingIntegrationOrder` omits their
artifact entries. Isolated work is not merged merely because it was cancelled; shared
checkout commits remain in later history, per the user's decision. `PLAN_ACCEPTED`
and the Auditor prompt disclose cancelled shared attempts, and the review range
includes the full shared delta from the plan base. Cancellation does not require
finishing the cancelled feature. Declared combined checks and acceptance still run
on the surviving candidate. When all nodes are cancelled, the existing plan cancellation
command runs instead of attempting to manufacture an accepted artifact.

`RECONCILE_WORK` releases a current `Task <id>:` plan hold only when that task is
currently cancelled. It does not release another hold, change a dispatch pause or
restore an old owner. No historical receipt is required. A residual unpaused queue
wait goes to the existing `QueueReview`, rather than returning without a review
request. A cancelled middle task's surviving prerequisites pass to its successors;
incoming edges remain available if that task is retried. Independent cleanup continues
past retained work, with one stable plan notice after per-resource observations.
Existing native events and the shared five-minute fallback drive subsequent
passes; there is no new polling timer.

`plan-work.test.ts` generates paths with the installed `xstate/graph` and checks
all work decisions. `plan-work-runtime.test.ts` exercises actual runtime commands,
SQLite, Git, checks and registered Auditor review using the existing scripted
`RunnerHost`. It covers cancellation, pause, restart, capacity, dispatch, combined
verification and integration. Retained unmerged cancelled work remains protected;
its cleanup wait is not an integration failure.

## Deleted-worker cancellation defect

Previously, both missing-session branches in `Cancellation.cancelWorkers()` set
`waiting = true` indefinitely. Native `RunnerHost.session()` null means an
authoritative missing session; transport errors throw instead. The plan remained
`cancelling` and could not reach its normal retry flow.

`Cancellation.cancelMissingWorker()` now rechecks the exact latest attempt and
current plan ownership/state, refuses unsettled attempt effects, and uses the
existing cancellation transition. `WORKER_SESSION_ABSENT` records the observation
with Unix milliseconds. It does not fabricate a worker success, interrupt another
session or delete the checkout. Native cleanup still checks dirty/unmerged work.
The owner can explicitly retry the cancelled task; the new attempt keeps the old
attempt and retained files available for review. Legacy `unknown` attempts are
explicit states and only the latest such attempt participates in cancellation.

## Verification

`lifecycle-machines.test.ts` traverses the declared XState graphs and rejects
unintended sink states. It also rejects illegal completion shortcuts. Runtime
regressions cover disappearance at initial and detailed reads and legacy unknown
attempts, followed by cancellation and retry with partial work preserved.
`store.test.ts` exercises a reopened connection and an illegal persisted update.
Graph reachability is distinct from satisfying native-resource or user-decision
prerequisites; recorded unknowns are not converted into successful execution.

## Live idle check replaces the idle report

No state waits for an `experimental.idle` report. A worker is idle when the host
reports it now: session not busy, no pending input, permission or form, no
running shell whose cwd is inside the worktree, and no active child session.
`RunnerHost.session()` supplies `busy`, `pendingInput`, `pendingPermissions`,
`pendingForms`, `runningShells` and `activeChildren` from the same reads every
tick; `WorkerObservation.backgroundBlockReason()` turns a positive shell or child
count into a visible `WORKER_BACKGROUND_WAIT` hold. `unknown` no longer exists:
an unreadable host throws and the next tick asks again.

Deleted with it: the `runner_native_idle` write path and its report, terminal,
pending-terminal, invalidation, stale-sequence and execution-start lineage; the
`WORKER_BACKGROUND_UNKNOWN` hold; the prior-continuation-background exception;
retained-repair idle lineage binding; and the `NativeCleanupSettlement` host
call. The plan, attempt and effect machines needed no new states: every hold the
idle report created exits on an observable event (the shell or child ends, the
session stops being busy) or on the existing `reconcile`, `retry` and `cancel`
controls. Existing holds whose reason names the retired report
("Native idle background observation ...") clear through the same
`resumeTransientObservationWait` path on the next observation.

## Cleanup removes a worktree without owner authorization

`cleaning`, `cleanup-blocked` and the `worktree-remove` effect keep their
transitions. `CleanupRecoveryAuthorization`, `WORKTREE_CLEANUP_RECOVERY_AUTHORIZED`,
`WORKTREE_CLEANUP_SETTLEMENT_OBSERVED`, the owner-epoch binding on them and the
`recover-cleanup` command are deleted. The effect moves to `completed` when the
change is contained in the checkout, the tree is clean and the worker is idle by
the live check above. A failed precondition keeps the effect `held` (or
`uncertain` after a native attempt) with its reason on the plan; the scheduler
re-evaluates it when an observed fact changes (`worktreeCleanupFactsChanged`),
every 5 seconds while the blocker is live activity, and every 60 seconds
otherwise. An unchanged blocker records neither a new `CLEANUP_BLOCKED`
transition nor new receipt history. `cleanup-blocked` exits through
`cleaning` (the blocker cleared or `integrated` was re-recorded), `integrated`,
`blocked`, `running` or `cancelling`.

## Cleanup preconditions do not block retry

A fresh `worktree-remove` effect that fails a precondition before native cleanup
is sent moves to `held`, with `notSent: true`. A later probe records `intended`
before sending native removal or retiring the loaded location. Unknown results
from attempted native cleanup remain `uncertain`; legacy ambiguous receipts are
not treated as proof of no send. The existing pending-effect checks do not treat
`held` as an in-flight effect. Dirty files remain intact while the owner retries
in a different attempt checkout. All three deleted-worker regressions now drive
a cleanup tick before retry and assert this distinction.

## Validation record

- Frozen runner suite: 749 tests, 9,584 assertions, zero failures.
- Final retained lifecycle validation: 92 tests, 1,059 assertions, zero failures,
  including the operation's serialized cleanup state.
- Final cleanup/retry regression selection: 20 tests, 418 assertions, zero failures,
  after adding the explicit `held` effect state.
- Storage: 19 tests, 148 assertions, zero failures.
- Read-only native vocabulary audit: 10,760 state-field entries across 17
  groups, zero unrecognized state values.
- `bun run verify` and `git diff --check` passed.

## Scheduler progress across plans

`TaskRuntime.runTick()` retries eligible plans after a failed native observation.
`reconcilePlan()` isolates plan stepping, terminal cleanup, and outcome delivery
by plan. It records changed failures as `PLAN_STEP_FAILED`,
`PLAN_CLEANUP_FAILED`, or `PLAN_DELIVERY_FAILED` under the current scheduler
fence. Error text is redacted before the transition record is written. These
records do not change the workflow state or clear a pending side effect. Lease
claim and stale fence failures still propagate.

An Architect renewal with a recorded failure in its current phase stays
eligible for recovery without aborting dispatch for other plans. The regression
for a failed worker lookup checks that a second plan starts, that repeated
identical failures produce one record, and that a later authoritative absence
settles the original cancellation.

Validation: `runtime.test.ts` and `lifecycle-machines.test.ts`: 352 tests,
5,787 assertions, zero failures. `bun run verify` passed.

## Recovery from observed dispatch stalls

- A retained verification no longer holds, so nothing needs to settle a held one
  when a worker continues: the call fails when its plan, task or attempt changed.
- `failMissingWorker()` settles an authoritatively absent worker as failed
  under the scheduler fence. It rechecks the current assignment and unsettled
  effects before releasing the reservation. Native lookup errors do not take
  this path; worktree contents remain available.
- `RunnerStore.dispatchReservations()` supplies both dispatch and Tasks'
  conflict display. `TaskReads.effectiveExecution()` displays write-scope and
  prerequisite waits while retaining the recorded task lifecycle.

On 2026-11-11, LZ-154's held operation
`c9716b2c-f69c-4664-8143-7cb14c60ff9f` was cancelled by the scheduler at
08:08:47 America/Detroit. A new prompt effect completed at 08:08:48 for the
same worker. The native Tasks RPC subsequently reported LZ-154 running,
LZ-203 waiting on LZ-154's write scope, and LZ-88 waiting on blocked prerequisite
LZ-72. The native active-session inventory included the LZ-154 worker.

On November 11, the LZ-203 Architect received
`Permission.DeclinedError` at 10:37:26 EST while OpenCode was reloading
loaded locations. Reload finished at 10:37:39 EST. The activation helper had
checked for open requests and in-flight tools but admitted an active session
between tool calls. For a live service-wide reload, wait for the native active
session inventory to clear. OpenCode can decline a call as its location
permission service closes. Retry the unchanged command after reload completes
if the plan state still allows it.

## Simplified orchestration: the request is the authorization

These rules are enforced by deleting states and gates, not by adding bypasses.
`lifecycleMachines` remains the only transition authority.

### No dead ends

`lifecycle-dead-ends.test.ts` enumerates every machine in `lifecycleMachines`.
Each transition event is classified as a directly observable event or an
Architect action (proceed, retry, reconcile, cancel). Every non-terminal state
must have a non-self exit of one of those kinds, and a state declared terminal
must really have none. A new state or event fails the test until it is
classified, so a stall-capable state cannot be added silently.

### Holds advertise their unblocking actions

`hold-actions.ts` maps each hold-reason family to the actions that unblock it.
`RuntimeJournal.hold()` advertises the caller's actions merged with that family's
actions; read-only `audit` never counts. A reason that matches no family still
advertises `reconcile` and `cancel`. `hold-actions.test.ts` checks every family
and that every literal reason in the runtime maps to a named family.

### Submit is admit

`lz-submit-plan` admits the plan and the scheduler runs its tasks; no Architect
`run` is needed. Base-commit and model-route preflight remain in admission. A
plan is saved as a draft only when the Architect passes `draft: true`; `run`
admits an explicit draft. Drafts created before this rule are admitted on the
next scheduler tick.

### Verification effects are re-runnable

`verify:`, `graph-verify:` and `mechanical-fix` effects only read the candidate.
When reconciliation finds no receipt, the effect moves to `failed` with
`superseded: true` (`EFFECT_SUPERSEDED`) and the same check runs again on the
current candidate under a new effect ID. `reconcile` no longer refuses while only
these effects are uncertain.

### Uncertain prompts, sessions, worktrees and scope instructions

Each step observes every unresolved effect, not only the first. What the host
shows decides:

| Observation                                                                                 | Result                                                                                                                          |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| The result exists (message, session, worktree at its base)                                  | `completed`                                                                                                                     |
| The attempt was cancelled or failed                                                         | `failed`, superseded                                                                                                            |
| `intended` (interrupted by a reload, or begun again by `reconcile`) and absent              | runs again in the same attempt under the same native id                                                                         |
| Creation failed and left the directory (typed failure, project setup included), begun again | still the untouched base with no worker: removed without force and created again, so setup reruns; otherwise preserved and held |
| A worktree Git has but OpenCode's list omits, at its base                                   | `completed`, adopted                                                                                                            |
| Another entry on the reserved path                                                          | preserved and held                                                                                                              |
| The worker is busy, waiting, archived or foreign, or a worktree at another commit is there  | `uncertain`, held                                                                                                               |
| `uncertain` and absent                                                                      | stays held until `reconcile` (`uncertain -> intended`, `EFFECT_REOBSERVED`)                                                     |

OpenCode v2.4.2 returns the existing record for a repeated prompt or session id
(`SessionInbox.reconcile`, `Session.create`), so running one again admits it once.
A `completed` or superseded effect ends the hold that names it
(`EFFECT_HOLD_RELEASED`) when nothing else is unresolved, in the same step or after a restart. A plan set running over
an effect that still cannot settle is held again, with a notice. A prompt whose
worker session no longer exists fails its attempt, which `retry` replaces.

### The owner is advisory; routing is cost-aware

Any live Architect session of the project may command a plan. The runtime
adopts it as owner (`OWNER_ADOPTED`, no version change). `planControlEpoch` and
every authorization bound to it are deleted; legacy rows that carry an
`ownerEpoch` still parse and it binds nothing.

When work needs judgement (a hold, outcome, question or review) the scheduler
routes it with `routeArchitect()` at delivery, when a new notice waits for the
Architect. An idle Architect that already has the news is never routed or
renewed; a plan step does not route:

| Owner state                                               | Decision                 | Reason       |
| --------------------------------------------------------- | ------------------------ | ------------ |
| Live, last model activity within `architectCacheWindowMs` | reuse (queue when busy)  | `warm`       |
| Live, cache expired, regardless of context size           | fresh Architect, adopted | `cache-cold` |
| Missing, archived, or not an Architect                    | fresh Architect, adopted | `missing`    |

The configured cache window defaults to five minutes. Prompt size never extends
it. Existing workers and attempts continue unchanged. The current renewal path
still transfers plan ownership; it does not rank task-context overlap or reset
context in place. Native context replacement and task-stream selection must not
use plan ownership as a relevance score. The decision is recorded once per change
as `ARCHITECT_ROUTED` with its reason. The
fresh session is created by the existing renewal machine (`renewalMachine`), so
the checkpoint from `lz-record-architect-continuity` seeds it; the old session is
left alone. The waiting notices move to the successor with its handoff. A
closeout reminder is keyed on its status and artifact, so the version bump of a
renewal transfer does not re-send it. `ensureArchitectOwner` runs before any early return in a plan step,
so routing always reaches a live Architect. `architectIdleWindowMs` remains only
as a deprecated alias of `architectCacheWindowMs`.

### A cancelled prerequisite drops its edge

`reconcileCancelledDependencies` removes the edge to a cancelled prerequisite
plan (`afterPlans`, `resumeAfterPlans`) or task (`dependencies`) through a plan
revision recorded as `DEPENDENCY_EDGE_DROPPED`, and notifies the Architect with
status `dependency-dropped`. Dependents continue; they are not held. A hold left
by an earlier version is released through the existing task and plan machines.

A task counts as cancelled only when a task or whole-plan cancellation was
requested since it last left a settled state (`planWorkNodes`). A reservation the
runtime released while its plan was held is also stored as `cancelled`, but plan
work reads it as a hold: it keeps its edges, blocks its successors and the plan,
stays in the integration order, and the Architect recovers its exact attempt.

## Source quarantine is deleted

The source-quarantine ceremony is gone: the `quarantine-source` command, the
`runner_source_quarantines` table and its pending/sealed phases, the
`quarantine` lifecycle machine, the source-guard registry, the `lz.source-fence`
RPC, `host.ensureSourceGuard` and `host.archiveRetainedWorker`, and the worker
tool guard that denied quarantined sessions. Each `ensureSourceGuard` call
against an unloaded worktree booted a full OpenCode location; 55 of them (13
sealed rows re-guarded every pass) froze the service.

A stopped worker's checkout now simply stays reserved until it is cleaned up,
which removal handles after the live idle check. `verify-retained` needs a
blocked, accepted or cleanup-blocked plan. Runner schema generation 9 drops the
table and moves any plan blocked on a quarantine through the plan machine
(`retireSourceQuarantines`, `PLAN_GATE_RETIRED`). Legacy retained operations
that carry a `sourceQuarantine` field still parse; it binds nothing.

Observation never boots a location. `workerObservation` reads location-scoped
inventories only when the location is already loaded, and the trajectory host
checks a recorded attempt workspace by path (`ownsRecordedWorkspace`), not by
asking the host to open the worktree.

## Scope review at verify

Scope is a model, not a path list: `writeScope` (edit), `createScope` (expected
structure) and `protectedScope`. `classifyChange` (`src/runner/scope.ts`) labels
each changed path `in-scope`, `expected-new`, `allowed-new` (a new file in a
folder that holds an edit- or create-scoped file, or a test/fixture beside or
mirroring one), `divergence` or `protected`. No new state exists.

- `protected` stops the candidate before the checks (`SCOPE_DECISION_REQUIRED`
  kind `protected`, `ArtifactScopeViolation`); `amend-scope` naming the exact path
  releases it.
- `divergence` does not block and never spends the repair by itself. The checks and the
  Fallow audit run. If they send the work back anyway, the divergence rides in that one
  repair. Otherwise it is `SCOPE_DECISION_REQUIRED` kind `divergence`, a `blocked` hold
  (family `scope-divergence`) quoting the worker's final message as its reason, advertising
  `amend-scope`, `retained-repair` and `cancel` (plus `reconcile`), so it appears in the
  recovery bundle. `amend-scope` covering every path continues the verified candidate to
  acceptance with no reconcile. `retained-repair` (artifact, attempt, reason) sends it
  back: `SCOPE_SENT_BACK`, then the same `CHECK_FEEDBACK` transition; once the repair is
  spent it is refused and the Architect accepts or cancels.
- `SCOPE_REPORTED` records the report (created, missing expected, divergences,
  accepted, size warnings); `task-accepted` carries it for the Architect.
- Reservations (`effectiveReservationScope`) are edit plus create paths; the
  derived allowance never reserves. A divergence into another task's scope is
  listed with that task in the report.

An accepted isolated attempt's `retained-repair` command records the repair and
moves that same attempt to `preparing` through the existing lifecycle transition.
Another writer's scope reservation delays its prompt; it does not reject the
repair request. `Dispatch.promptAdmissionAllowed()` checks scope, adoption and
capacity before the worker resumes. The queued repair survives restart and keeps
its session, workspace and route. Exact assignment, native worktree ownership,
artifact and current Architect checks still apply at admission.

An explicit `resume` of a stopped retained repair (failed, cancelled, exhausted or held
before its prompt) is one ordinary terminal continuation. Current facts decide: the live
owner, the task, the exact attempt, session, workspace and route, an idle worker on an
input delivered to that attempt, and the scope reservation. Past holds, cancellations,
receipts, HEAD and checkout contents do not. The resume records the native input it
continues from; prompt preparation reads that one receipt and the worker again. Normal
verification checks whatever the worker produces.

## Hold audit

Holds raise only for real, directly observable loss, with an advertised unblock.

- A write-scope overlap during mechanical preparation is a warning
  (`SCOPE_OVERLAP_WARNING`, recorded once); it never holds.
- An interrupted worker resumes by itself: the runtime issues the exact-attempt
  `resume` once per input (`WORKER_AUTO_RESUMED`, at most three per attempt). The
  hold stays only as the fallback and advertises `resume`.
- A worker that went idle without a completed response to its input fails the
  attempt (retried through the normal path). A completed turn for a different
  input stays a hold that advertises `reconcile`, so the Architect can bind it
  as a review input.
- Runner schema generation 11 runs `retireStaleHolds`: plans blocked on a hold
  the simplified code no longer raises (`experimental.idle` background
  observation, `Recovery uncertain for verify:/graph-verify:`, the old
  interrupted-worker text, the scope-reservation hold) move through the plan
  machine, and verification effects that never produced a receipt are
  superseded so the check re-runs. A retired cleanup hold resumes `cleaning`.

## Retained verification is one call; continuation fingerprints are deleted

`verify-retained` verifies one commit in a temporary worktree with the task's
declared checks and records pass or fail. Its operation machine is
`pending -> task-checks -> accepted | failed | cancelled`; a plan cancellation
cancels a live call and nothing else resumes it. A failure notifies the Architect
(`retained-verification-failed`) and the Architect runs `verify-retained` again.
On a pass the task accepts the commit (`RETAINED_ACCEPT`), a plan stopped on that
task's failure runs again, and the ordinary combined check accepts the plan; the
call never accepts the plan itself.

Deleted: retained generations and their paged inspection view, check retry
authorizations (`retry-authorized`), the `held`, `task-accepted` and
`combined-checks` states and the combined phase, the `extend-verification-deadline`,
`continue-retained-check` and `cancel-retained-verification` commands with their
schema fields, the plan-version binding on an operation (a stranded operation read
"retained operation binds plan version 43, while the plan is now version 59"),
`settleSupersededRetainedVerification`, and the combined-check continuation binding
and its fingerprint. `resume` without a task re-runs the combined check on the
current candidate: a blocked, unaccepted plan runs again, and its combined check
effects without a conclusive receipt are superseded. Stable change identity (tree
OID, patch-id, `refs/notes/lazers`, containment proofs) is untouched.

Runner schema generation 12 runs `retireRetainedVerificationGates`: an open
operation closes as `accepted` when a task-acceptance event names it, otherwise
`cancelled`, and its checkouts clean up through the terminal reconciler;
payloads lose the generation, plan-version, authorization, quarantine and
fingerprint bindings; the generation column leaves the operation, evidence and
resource tables; `retry-authorized` checks become `completed`; a plan blocked on
a retired binding moves through the plan machine; queued held-verification
notices are superseded. Older operations that carry a combined checkout still
parse that field so terminal cleanup can remove it; nothing creates one. Amendments
recorded by earlier deadline extensions still resolve for the exact checks they
named; nothing records a new one.

## Commands are decided by the recorded state, not a caller version

No model-facing tool takes `expectedVersion` or `expectedRevision`; a model has no way to learn
a counter except by calling `lz-inspect-plan` first. `src/runner/plan-commands.ts` maps each
plan command to the plan-machine event it drives and the states it may start from; legality asks
`lifecycleMachines.plan`. A refused command names the state and what applies, for example
`Plan is integrated; retry is not available. Available: none.` The check runs before any
asynchronous effect and again inside the command transaction.

The runtime still compares against the plan version it read itself when it began handling
the command (`PlanMovedDuringCommand`). If a tick moved the plan between its native or Git
observation and its transaction, the command is re-read and re-evaluated, at most three times,
then fails naming the current state. Idempotency stays on `requestID`; a receipt recorded with a
legacy `expectedVersion` still matches a replay without it. A stray `expectedVersion` or
`expectedRevision` from an older prompt is dropped before validation (plan command, recovery
tools, `lz-configure-models`). The Desktop route editor keeps its own `expectedRevision` guard,
because two open panels can edit one route.

## Accepted plans can be cancelled

`accepted` already reaches `cancelling` in `lifecycleMachines.plan`; two gates hid it.
`PLAN_COMMANDS.cancel.from` now lists `accepted`, and `commandCancel` no longer carries its
own `terminalPlanStates` guard, because `planCommandProblem` is the single legality check.
`integrated` and `cleanup-blocked` stay uncancellable: integration is already recorded.
Cancelling an accepted plan (`lz-plan-command` `{action:"cancel", planID, reason}` from its
Architect) settles in `cancelled`, releases dispatch reservations, and the terminal cleanup
tick removes owned worktrees non-forced; a worktree holding unmerged commits is preserved
as a `held` `worktree-remove` effect.

## A retry can leave the shared checkout

`PlanInput.workspaceMode` is fixed once an attempt exists (`changeSchedule` refuses it), and a
shared task is scheduled in the project checkout behind every active dispatch reservation.
`retry` with `workspaceMode: "isolated"` now revises the plan body the same way
`selectSharedWorkspace` does for `shared` (a `runner_plan_revisions` row and a
`WORKSPACE_SELECTED` event with `mode: "isolated"`), so the new attempt gets a native
`.worktrees` workspace. The earlier attempt's workspace and receipts are untouched.

## Stale attempts stop holding reservations

A dispatch reservation is derived from `activeProjectAttempts()` (attempts in `preparing`,
`running` or `verifying`), so an attempt nobody settles reserves its checkout and write scope
for good. The reconcile tick (`settleStaleAttempts`) gives such attempts a machine-decided
exit that needs no Architect contact:

| Condition (latest attempt of its task, no `intended`/`uncertain` effect)                      | Attempt becomes                        |
| --------------------------------------------------------------------------------------------- | -------------------------------------- |
| Node already `accepted`/`incorporated` (retained acceptance that predates attempt settlement) | `accepted`, node artifact adopted      |
| Plan `blocked`; session absent, or archived and quiet                                         | `failed` (retry/resume stay available) |
| Plan `cancelled`/`failed`/`exhausted`; session absent, or archived and quiet                  | `cancelled`                            |

A live session (not archived, busy, pending input/permissions/forms, running shells or active
children) is never settled: it is a retained worker the Architect may resume. Each settlement
records `ATTEMPT_STALE_SETTLED` with the cause. The two live `verifying` attempts on `running`
plans were the first case: retained verification had moved the node to `accepted` (event
`RETAINED_ACCEPT`) through a code path that did not also move the attempt.

## Recovery bundle

A failed task or a held plan waits for its Architect to choose an unblocking action.
When Architect contact was paused, or a notice went unanswered, that work sat for
weeks. The scheduler now hands every stale item to an Architect as one bundle.
No state or transition is added: an item is a reading of existing plan, node and
attempt states, and a bundle is an outbox row plus a journal event.

`src/runner/recovery-bundle.ts` collects an item when all hold:

| Rule      | Definition                                                                                                                                                                                                                                   |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kind      | plan `blocked` or `failed` (held-plan); node `failed`, `exhausted`, or `blocked` with a failed latest attempt in an open plan (failed-task); plan `accepted` (accepted-unintegrated); `cleanup-blocked`; `cancelling` (stuck-cancelling)     |
| Stale     | no meaningful transition on the plan for `RECOVERY_STALE_MS` (2h). Observation events (`OUTCOME_`, `ARCHITECT_`, `CLEANUP_`, `EFFECT_`, `SOURCE_`, `WORKER_`, `OWNER_`, ...) do not count; an Architect command does, so acted-on work waits |
| Not live  | no attempt of the item has a session that is busy or has pending input, permission or form; a `native-input` hold is excluded                                                                                                                |
| Not ended | `cancelled`, `integrated` and disposed tasks never appear                                                                                                                                                                                    |

Each item carries its `LZ-n` reference, panel state word and explanation
(`taskStateView`, `taskExplanation`, `taskReasonView`), hold family, the
unblocking actions the plan state accepts (`HOLD_FAMILIES` filtered by
`planCommandProblem`), the reusable facts (artifact commit, whether it is an
ancestor of the landing HEAD, whether its checks passed, the owned worktree's
unmerged commits and uncommitted edits, whether the worker session still exists)
and `recommend()`'s advice. Item keys hash plan, task, state and reason, so a
changed condition is a new item.

Delivery, each tick, only while Architect contact is `enabled` and the scheduler
holds the lease:

```
collect() ──> every item covered by the latest bundle? ──yes──> nothing
     │                      (pending, or delivered < RECOVERY_REPRAISE_MS ago)
     no
     v
receiver(): live Architect among plan owners, notice recipients, continuations,
            task submitters; none -> ensureArchitectOwner (existing continuation path)
     v
runner_outbox row  id = hash(project, generation, item keys)   INSERT OR IGNORE
+ RECOVERY_BUNDLE_RAISED on the anchor plan (same transaction, generation checked)
     v
OutcomeDelivery.deliver(): one coalesced notice to that session; the replaced
bundle's queued notice is cancelled, a pending one is superseded
```

Exactly once: the generation is read and the row inserted in one transaction under
the scheduler fence, and the id is deterministic, so a restart or a second
reconciler finds the generation taken. A bundle whose Architect is gone is
superseded and retried after `RECOVERY_RETRY_MS`. While paused nothing is
created; the set is recomputed from state, so it is retained. A delivered bundle
that stays unanswered is replaced by a new one after `RECOVERY_REPRAISE_MS` (6h).

Authority: plan ownership is advisory. Any live Architect of the project may command
a plan, and the command adopts it (`OWNER_ADOPTED`), so the bundle needs no
handover for plans owned by archived or cold sessions.

Observable: the `RECOVERY_BUNDLE_RAISED` event (count, keys, session, replaced
bundle) and `RecoveryBundles.status()` (items waiting, open bundle state and count).

## Worker concerns and Architect takeover

The recovery detector (`src/recovery/detector.ts`) reads each running task's recorded
trajectory every tick and records a concern through the handoff store when a rule matches:
one command failing again with no pass between (`src/recovery/check-ledger.ts`), repeated
verify/repair cycles, reopened after acceptance, spend without file changes, failing tool
loops, out-of-scope writes, an optional spend ceiling. It never holds, interrupts or stops a
worker. Size asks for an assessment; only the user's spend ceiling advises a takeover. A task
whose rules throw is recorded and the others still run. Thresholds come from
`scripts/replay-concerns.ts`.

```
tick: observe seen checkpoints -> rules -> health notices -> bundle -> ask for accounts
                                    |                          ^              |
                                    v                          |              v
                    concern versions (handoff store)   response in item key <- worker account
```

- Concerns travel in the recovery bundle as `worker-concern` items with a brief read when the
  notice is raised (`src/recovery/brief.ts`), only while Architect contact is enabled. An item's
  key is its concern, version and newest answer, so an answer is delivered through a reload and
  after a decision. A replacement bundle names what an earlier, read one gave in full.
- A new concern asks its working worker once for an account, as the runtime actor
  (`src/recovery/worker-accounts.ts`). Nothing waits for it. Idle workers are not started.
- A correction that was seen and whose check failed the same way in a later run, after a change
  or a finished turn, is one new concern version (`detector:recurrence:<requestID>`), whatever
  the measure. It follows the task across attempts. Results are derived; there is no new state.
- The first health check (60 minutes of worker time, once per task, recorded approval waits left
  out) is a `health-check` concern whose version 1 is not listed as a struggle and one outbox row
  (`worker-health-check`) whose id is the check's, so it survives coalescing and is not repeated.

A takeover is the Architect finishing a task itself. `lz-request-handoff {attemptID, reason,
requestID?}` is one blocking call; its steps are transitions of `takeoverMachine`
(table `runner_takeovers`, runner schema generation 13):

```
notifying --notice steered into the busy worker--> awaiting-handoff
    | worker absent, archived or idle                  | worker draft saved, turn ended,
    v                                                  | worker gone, 5-minute window passed
stopping <---------------------------------------------+
    | worker quiet, or 60 s after interrupt: WIP tree snapshot under
    v refs/lazers/takeover/<id>, worker attempt -> cancelled, task and plan -> running
taken-over      (cancelled: plan cancellation, or the task was accepted meanwhile)
```

The notice is claimed in the row before it is sent and never resent. The scheduler advances
open takeovers each tick and leaves their worker attempts alone, so a call cut short by a
reload is finished by the next tick, which notifies the Architect (`takeover-ready`); repeating
the call with the same `requestID` returns that result. The worker answers with `lz-takeover-handoff`: one call,
plain-text fields (done, remaining, workspaceState, struggledWith, tried, notes), never rejected
for its shape (anything else is kept verbatim as `raw`) and never reviewed. A full
`lz-verify-handoff` draft is also read. With no answer the handoff is a note marked
`author: "runtime"`. Recorded facts (failing checks, open concerns, attempts, tokens) and the
workspace's commits and uncommitted paths accompany every handoff.

`taken-over` opens a new attempt for the task in the same workspace and base, with
`policy.takeover = {takeoverID, architectSessionID, fromAttemptID}`, `agent: "architect"` and
`repairAttempt: true`. Its session id is `lazers-takeover:<id>`, which the runtime's host view
reads as an absent session, so no worker observation, usage or interrupt touches it; its
token count stays unknown because the Architect session's spend is not separable. The
scheduler skips it while `running`. `lz-plan-command takeover-submit` moves it and its task to
`verifying` through the attempt and task machines, and the ordinary `verify()` runs: mechanical
fix, authored checks, Fallow audit, scope. A failure returns the same attempt to the Architect: attempt
`verifying -> preparing -> running`, task `RESUME`, and the plan holds with reason
"Takeover verification failed: <checks and Fallow findings>" (hold family
`takeover-verification`, actions `takeover-submit` and `cancel`), which the recovery bundle
lists if unanswered. Each submission is recorded (`TAKEOVER_SUBMITTED` with its count). Each submission gives the attempt a new input identity
(`message_id = takeover-<id>-submission-<n>`, artifact cleared), so mechanical-fix and check
effects of an earlier submission are never matched: the fix and every check re-run on the tree as
submitted. A repair attempt is a new attempt and a retained repair a new input and generation, so
neither collides the same way. A submission is also accepted from a `verifying` attempt whose
verification is held, which makes `takeover-submit` the exit from any verify-time hold.

A takeover attempt belongs to the plan's current Architect, never to its synthetic session:
`settleStaleAttempts` skips takeover attempts. When the plan's owner is no longer the
Architect that started it, the live owner is told once (`TAKEOVER_OWNER_CHANGED`, notice
`takeover-continued`) and the plan keeps running. With no live owner the plan holds with "Takeover
abandoned: …" (family `takeover-abandoned`, actions `takeover-submit` and `cancel`;
`TAKEOVER_ABANDONED`), which the recovery bundle lists; any live Architect continues. While the
attempt is `running` the queue review wakes an idle Architect on its normal cadence. A takeover
attempt receives no scope instruction; one recorded by an earlier build settles skipped. The only
other exits are acceptance and plan cancellation (the absent synthetic session settles it
`cancelled`). Every other consumer of absent sessions (auto-resume, interrupted and missing-worker
handling, `HOST_ACTIVE_STALE` usage reads) runs only through worker observation, which takeover
attempts never enter; the detector skips them.

## Project and global dispatch pause

`dispatchPauseMachine` (`src/projects/pause-machine.ts`, key `pause` in `lifecycleMachines`) has two
states, `enabled` and `paused`. Events `PROJECT_DISPATCH_PAUSED` / `GLOBAL_DISPATCH_PAUSED` enter or
re-enter `paused` (a repeat updates the reason); `PROJECT_DISPATCH_UNPAUSED` /
`GLOBAL_DISPATCH_UNPAUSED` leave it. Unpausing an `enabled` scope is rejected by the machine;
`setPause()` treats it as a no-op. Rows live in `lazers_dispatch_pause(scope, state, reason, by,
updated_at)`, `scope` being `global` or the project key (`src/projects/pause.ts`).

Pause means: no new dispatch; running work finishes and is verified; nothing is cancelled. The
effective state of a plan is the strictest of global, project and plan. A project or global pause
has no resume condition. `RunnerStore.effectiveDispatchPause()` joins the three; the plan's own
`dispatchPause()` still drives its resume-after-plans logic and the Architect pause tool. The
Architect-contact pause is a separate switch that stops notices, not work.

| Decision                                                    | Reads                         |
| ----------------------------------------------------------- | ----------------------------- |
| Tick: ready tasks of a running plan (`step`)                | `effectiveDispatchPause`      |
| Tick: queue-review wait list and reservation wait           | `effectiveDispatchPause`      |
| Dispatch admission (`dispatch`, last check in its txn)      | `effectiveDispatchPause`      |
| Scheduling facts snapshot (`pause_reason`)                  | project or global overlay     |
| Tasks reads, Tasks `paused` state filter, `lz-inspect-plan` | effective pause, with `level` |

Active attempts, takeovers in progress, verification, retained repair of an owned attempt and
reservations are not dispatch and ignore pause. A project not yet registered has no key, so only
the global pause applies to it until its registration lands.

## Project profile revisions

`profileRevisionMachine` (`src/projects/profile-machine.ts`, key `profile` in `lifecycleMachines`) has
two states: `active` and `superseded`. A revision is written `active` by the Architect's tool call or
by a Settings save, and the next revision of the same project moves it to `superseded` with the one
event `SUPERSEDED`; `superseded` is final. There is no approval step. Rows live in
`lazers_profile_revisions` (append-only: only `state`, `decided_at` and `decided_by` change) with
their command proofs in `lazers_profile_proofs` (`src/projects/profile-store.ts`). A superseded
revision stays readable by id, which is how a run that started with it keeps it
(`lazers_profile_pins`). Dismissing the setup notice is the project setting `setupDismissedAt`, not a
state.
