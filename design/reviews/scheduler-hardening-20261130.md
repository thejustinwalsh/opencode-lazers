# Scheduler hardening — 2026-11-30

Status: committed and active in regular OpenCode at `5a1f674b4`. The cancelled-task
plan hold released automatically; the retained Auditor is executing native tools.
Shared commits remain and receive explicit disclosure and full candidate review.

## Scope and cause

`v0.2.1:src/runner/plan-step.ts:605` already treated every cancelled task as a
plan-wide failure. Task-scoped cancellation (`2d422ccc7`, after that release)
exposed this old policy when independent work remained. `lifecycleTransition`
validated each transition; it did not select the action which would make progress.
The old dead-end tests checked graph exits, not their execution by the runtime.

This change consolidates the final work-selection decision in the existing plan
XState machine. It does not replace the effect journal, native host, capacity,
cleanup or Architect coordination, and does not claim those entire systems are now
implemented inside one machine.

## Corrections

- `planMachine`: ordered `EVALUATE_WORK` guards choose dispatch, active worker wait,
  reservation wait, failed-task review, cancellation, combined verification or a
  wait with an existing wake-up/review path. Persisted states are unchanged.
- `PlanStep.step`: consumes that decision and removes the competing terminal-work
  predicates. Residual unpaused waits return to `QueueReview` rather than silently
  returning. No new polling loop or notification subsystem.
- `RECONCILE_WORK`: clears only a currently cancelled task's own `Task <id>:` hold,
  in the current fenced transaction. An unrelated hold, owner decision, cancellation
  in progress or dispatch pause remains authoritative. No old-receipt match.
- `remainingIntegrationOrder`: omits cancelled artifacts from combined verification
  and its current-input checks. It preserves original task history and worktrees.
  Combined checks and acceptance criteria are not silently rewritten.
- All cancelled tasks use the existing plan cancellation flow; they do not become
  accepted work or wait for an impossible artifact.

## Test boundary

The repository already has a scripted `RunnerHost` in `runtime.fixture.ts`, including
native sessions, delayed completion, interrupts, forms and Auditor responses. New
runtime tests use it with real SQLite, Git, verification commands and registered
review tooling. This makes failures repeatable without inference credits. It is a
host-boundary mock, not a test of OpenCode's real provider transport or model behavior.

`xstate/graph` generates paths through all eight decision outcomes. Runtime scenarios
exercise pause → cancel → restart/unpause → dispatch → verification → review →
integration, a cancelled prerequisite releasing its successor, and all-cancelled
plans reaching cancellation. The unpause assertion runs before an extra test tick;
production `CommandPipeline.requestTick` starts the next worker.

The first broader named run exposed 16 missing-table failures in the custom
startup-recovery fixture. That fixture omitted the schema installer introduced by
`fa8f49e81`; it now installs `integrationReviewInstallationExtension`, as production
startup does. Its 17 tests pass separately. Constructors do not regain hidden schema
installation.

A cancelled worker deliberately creates an unmerged commit in the new integration
scenario. The surviving work integrates and records `INTEGRATION_RECORDED`; cleanup
then preserves that cancelled work and reports `cleanup-blocked`. The test asserts
both facts, rather than deleting unmerged work to obtain a terminal label.

## Research basis

[Stately's model-based testing guidance](https://stately.ai/docs/model-based-testing)
recommends event-sequence tests against the implementation, not merely individual
transition assertions. The installed XState graph package supplies path generation;
no test framework dependency is added.

[Temporal's workflow definition guidance](https://docs.temporal.io/workflow-definition)
separates deterministic workflow decisions from external execution and uses replay
to check recovery. The application here is to preserve LAZERS' existing journal and
host adapter while consolidating decisions and exercising restarts, not to add
Temporal or another orchestration engine.

Pine's primary [baseline report](https://github.com/pmndre/pine/blob/next/baseline/RESULTS.md)
was subsequently located and read. It records 59 checks in ten suites against
`tests/mock.mjs`, a scripted OpenAI-compatible server, with no real model. It covers
the pi SDK's concurrent sessions, retries, steering, restart, compaction and MCP
behavior, and explicitly excludes Bun as host and real model quality. LAZERS' current
`RunnerHost` fixture tests a different boundary. A native provider-level follow-up
can use OpenCode's pinned `aisdk.hook('language')` or a test-only compatible endpoint;
it must exercise the real session/tool loop with scripted responses, without changing
normal sessions or introducing a product daemon. That transport layer is not claimed
implemented by the host-boundary tests in this change.

## Results

The first integrated tree passed 83 named tests across ten files plus 25 wake-up,
selection and idle tests. Opus then rejected that tree: see
[the independent review](scheduler-hardening-opus-20261130.md). Its probes exposed
stale decisions, shared-checkout ancestry and skipped early exits which the passing
suite did not cover. Those passing results were not activation approval.

Corrections now use the actual plan state, re-observe after capacity awaits, and
apply mutations in the existing fenced transaction. Runtime cancellation calls the
shared cancellation implementation as `runtime`, never through a borrowed Architect
identity. All-cancelled plans settle before afterPlans waits, including when contact
is paused and the old owner is absent. Failed tasks can be cancelled; a stopped
cancelled worker can be explicitly retried while its siblings work or after combined
acceptance. Cancelled middle tasks pass their surviving prerequisites to successors.
Adoption, completion priority and outcome coalescing use the same settled-work
semantics. Independent cleanup continues past a retained tree without deleting it.

Nineteen focused decision/race/command tests pass on these corrections, including
retry, owner reassignment and plan cancellation injected at the capacity await.
The shared-checkout decision is recorded below. Skipping a cancelled artifact entry
cannot remove a commit already inherited by another task.

Final named-suite results, follow-up review dispositions and live activation are
recorded below. Tests cannot establish that every possible native event order is covered;
generated machine paths and scripted host cases are separate checks.

## Operator activation correction

The driver built `dist/server.js` before Opus finished review. OpenCode's native
bundle watcher loaded that intermediate candidate: the optional plan changed from
blocked version 26 to running version 27, while its four waiting nodes still had no
attempt. Therefore “not activated” in the earlier status was incorrect. No new
optional worker was observed from that change, and no database repair was performed.

The driver rebuilt every server entry from committed source `90383bb17` using an
operator-only Bun build override, leaving candidate source untouched. Native
`location.reload()` at Unix ms `1796007867828` completed in 2,156 ms, preserving all
three active sessions. The next read observed the optional plan back at blocked
version 28 under the old cancellation rule. Workers and retained changes survived.
`AGENTS.md` now states that writing the watched server bundle is activation; review
must precede that write. This is an operator correction, not a new product gate or
automatic window reload.

## Follow-up corrections and current checks

[Opus's follow-up](scheduler-hardening-opus-followup-20261130.md) closed the central
step races but rejected surrounding cleanup/retry behavior. The current candidate
aggregates one stable cleanup notice after per-resource observations, keeps incoming
edges of cancelled tasks for retry, clears obsolete combined artifacts on retry,
releases a cancelled failed task's current hold, and leaves landed cleanup obligations
separate from plan cancellation. Late holds cannot override cancellation. A separate
counterexample showed a late combined-verification failure overriding a newer retry;
it failed before the correction. `PlanFinish` now applies `acceptedInputsCurrent`
after asynchronous target/working-tree/acceptance reads, before failure as well as
acceptance. No new receipt or fingerprint gate was added.

Checks on these corrections:

- Fifteen asserted scheduler race tests passed before the additional stale-retry case.
- That stale-retry case failed first (`blocked` rather than `running`); the corrected
  version is included in the final core run.
- Seven cleanup-convergence, native-cleanup and failed-resume tests pass after their
  custom fixtures use the production schema installer. Their previous six missing-table
  failures also reproduce on committed HEAD, per Opus.
- Two adoption tests pass, including adoption with a cancelled sibling.
- Both new cleanup races pass: a later resource wakes cleanup independently, and a
  plan move during native cleanup does not strand a failed removal effect.
- `bun run verify`: no type errors, 122 existing lint warnings, no lint errors.
- All twenty server entries compile to `/private/tmp/lz-hardening-candidate-dist`;
  this validation does not write the watched `dist` directory.

The first count of all outbox/transition rows in a cleanup test incorrectly included
the required five-minute queue review. The revised assertion counts cleanup decisions
and cleanup notices, while retaining the unchanged plan-version assertion. It does
not suppress or weaken queue review.

A superseded cleanup intent now carries `superseded:true`; older failed removal rows
with `notSent:true` also replay through the existing effect journal. Every removal
still re-observes current ownership, native activity, cleanliness and containment.
No earlier useful work or failure record is deleted.

## User decision and closure

The user selected **keep commits; disclose and review them** for shared-checkout
cancellation. `cancelledSharedSources` reads current cancelled nodes and their exact
latest attempts in the plan home. Acceptance records that binding in `PLAN_ACCEPTED`
and the Architect notice. Auditor receives the same source context; its reviewed
range extends to the plan base so an already-advanced target does not hide those
changes. Cancelled sources are not mislabelled accepted participants and their old
feature requirements are not reinstated. There is no extra acceptance gate.

The shared runtime test verifies that the cancelled file remains in the combined
artifact, the task stays cancelled, acceptance discloses the exact attempt, and the
managed Auditor prompt and baseline include it even after the target advanced.

[Opus's closure review](scheduler-hardening-opus-closure-20261130.md) closed seven of
nine follow-up findings and found no remaining High among them. Its two remaining
items are corrected: cleanup facts ignore abandoned failed removals, matching the
executor; the stale cleanup-notice instruction to cancel landed work is removed.
The new cleanup race also asserts no native inventory read on subsequent idle ticks.

The current core suite passes **57 tests across 12 files**. The final shared/cleanup/
outcome run passes **7 tests across 3 files**, overlapping two cleanup tests in the
core run. The current shared case was added after that core run. Compilation of all
20 server entries succeeds in an unwatched directory. These counts do not represent
the full repository suite or every possible native event ordering.

## Integrated rollout and native observation

- `90383bb17`: startup recovery fixtures use the production review installer.
- `996cc1e83`: current-work decisions, cancellation/retry/dependency repair, stable
  independent cleanup, late-result protection, shared-work disclosure and regressions.
  Of its 1,467 added lines, 961 are tests/fixtures; production is +506/-116 (net +390),
  including the extracted existing plan definition. No new persistent state, table,
  timer or model/provider restriction was introduced.
- `5a1f674b4` merges Architect's repair-only `6d4046628`, excluding unfinished LZ-315
  implementation. It reuses native session placement for Auditor and Implementor
  prompts and normalizes native default-effort readback. The shared-review prompt
  survived the merge conflict. **82 native/review/shared/runtime tests pass across
  four files**, and `bun run verify` passes with 122 existing warnings, no errors.

Architect's native activation question was answered “Driver coordinated rollout.”
All regular/active native forms and pending permissions were empty before the
reviewed bundle write. Normal build and service-only `location.reload()` completed
at Unix ms `1796009663558`, in 2,597 ms. Both active sessions survived unchanged;
no Desktop window reload occurred.

Optional plan `f9d6ee9f-ed67-4426-ae7a-2256c5515061` automatically changed from
blocked version 28 to running version 29. Its `CANCELLED_TASK_HOLD_RELEASED` record
names LZ-320's exact task and previous reason; LZ-320 remains cancelled and LZ-321
accepted. No manual run, retry, unpause, scheduler command or SQL repair produced
that change. Desktop Tasks showed LZ-294 running and named the remaining checkout
reservations/prerequisites: LZ-316/LZ-317 wait on LZ-294, LZ-318/LZ-319 on predecessors.
This establishes the hold correction, not that those waits are optimal or that the
queue is empty.

The driver sent one deployment-complete notice through the regular Desktop composer.
Architect then resumed the existing managed review
`02b89ba0-0161-4b22-9609-997bdcf5f5b0`, round 3. At Unix ms `1796009836070`, the native
Auditor `ses_e4e5127cb0a848d19d97c97b8e724f3c` was active, unarchived and in the recorded
review worktree, with `prompt_sent=1`. Subsequent native messages contain completed
and running shell calls; `native_tool_call_display` records successful Auditor calls
with Unix `called_at`/`completed_at` timestamps. The original LZ-294 worker remains
active in parallel. This demonstrates real review execution beyond prompt admission;
it does not establish the review's eventual result or final LZ-315 integration.

Auditor calls are in the all-agent native tool ledger, not the task-attempt-only
`runner_progress` view. `recordToolHook` calls `appendToolCallIn` before its worker
assignment filter. The initial check of the narrower table was not evidence of
missing telemetry and did not result in another log or schema.

Remaining release work and the existing Changes UI loading defect remain under the
native roadmap. This increment does not declare the whole repository suite green,
all native interleavings covered, or the 0.3.0 release complete.

## Follow-up task coverage

The user requested explicit task coverage for report shortcomings. The driver
checked stored task objectives and current code after `a3c634b82`:

| Finding or remaining work                                | Disposition                                                                                                                                                                                                                   |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1 shared cancelled commits                              | Implemented under the user's keep/disclose/review decision: `cancelledSharedSources`, the acceptance notice and managed Auditor baseline; `plan-shared-sources.test.ts`.                                                      |
| D2–D6 stale decisions, ownership and all-cancelled waits | Implemented in `PlanStep`, `planWorkDecision` and `PlanFinish`; `plan-work-races.test.ts`.                                                                                                                                    |
| D7, D13 and N2/N4/N7 cancellation/retry                  | Implemented in existing commands and lifecycle transitions; command, task-cancel and race tests.                                                                                                                              |
| D8 and N1/N6/N8/N9 cleanup                               | Implemented in cleanup executor/facts and outcome notice; convergence and cleanup race tests. `readCleanupFacts` ignores failed removal effects.                                                                              |
| D9 adoption                                              | Implemented using settled siblings and `remainingIntegrationOrder`; cancelled-sibling adoption regression.                                                                                                                    |
| D10/D11 and N3 dependencies                              | Implemented by reconciling after task advancement and `withoutCancelledDependencies`; preserves incoming retry edges and surviving prerequisites.                                                                             |
| D12 competing settled predicates                         | Queue rank and outcome coalescing use the corrected settled-work contract.                                                                                                                                                    |
| N5 late holds/results                                    | `RuntimeJournal.hold` respects cancellation; `PlanFinish.acceptedInputsCurrent` is checked after asynchronous reads before failure or acceptance.                                                                             |
| Native Auditor placement/default effort                  | Integrated `6d4046628` through `5a1f674b4`; existing LZ-315 retains its review and attempt.                                                                                                                                   |
| Real provider/session/tool-loop test boundary            | Architect submitted LZ-323 (`295bc281-1e5d-48c3-b763-4083a53f7c08`), plan `e10f09c8-caf7-4bde-a99e-1b9ea7131aa2`, priority 5. Stored node is queued and plan running; no implementation completion is claimed.                |
| Remaining lifecycle/resource repair                      | Existing LZ-310–LZ-314, plan `e0837a68-c752-46bd-94d7-a134a9dd8c65`; reuse, do not duplicate.                                                                                                                                 |
| Changes loading and comparison scope                     | Accepted repair tasks `d5e8d05e-d8f9-405d-b172-b7a680d5f991` and `455cfc30-98f1-4d9a-a8b0-34cf21f8a901`, plan `f7223f4b-88c2-4a3d-a9e8-83f57fd830b5`; acceptance does not establish final integration or Desktop walkthrough. |
| Assembled release qualification                          | Existing LZ-322 (`e3e74daf-e554-4b98-81bd-f70c24654f06`), plan `745d246b-65bd-4225-9368-b5946ffd180e`.                                                                                                                        |

Before the request, regular Desktop showed LZ-294 and LZ-316 running. The native
form inventory contained no pending forms or permissions. The request preserves
those workers and pending integration and does not authorize a window reload.

Architect also completed LZ-315 integration through receipt `bc0e97e4-e821-482e-8703-617133346c08`, Auditor final commit `2d48ba802f6628cc6c10b8bacc2707dc54174154`, and fast-forwarded the current checkout to that commit. The Changes managed review `5ed4a634-a26b-4ee4-bd61-b22dab82ba93` resumed for its existing F1 correction; it was not treated as a new scheduler task.
