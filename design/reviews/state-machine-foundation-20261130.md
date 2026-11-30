# State-machine boundary corrections — 2026-11-30

## Corrections

| Failure                                                                                                               | Current correction                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runner sees an idle foreground and misses delegated work or undelivered results, especially outside loaded locations. | `nativeHost.session` reads the native job ledger before inbox/execution facts, returns `pendingJobs`, and withholds an outcome while jobs remain. `workerHasBackgroundWork` supplies the shared verification, recovery, review and cleanup predicate. Foreground `busy` remains distinct.                                                                                                 |
| Background recovery depends on display-text matching.                                                                 | `PlanWait` defines current wait context. `RuntimeJournal.hold` stores it with the XState transition. `resumeTransientObservationWait` reads the current row; it needs no historical receipt. Existing legacy wording remains readable. A new state decision clears the old context through `runner_plan_wait_reset`; the owning handler sets replacement context in the same transaction. |
| An archived worker bypasses the live-work stop path.                                                                  | Cancellation and takeover inspect actual foreground/delegated work; archive status alone no longer establishes settlement. The archived-job takeover regression passes.                                                                                                                                                                                                                   |
| Automata's failed prompt adopts another input merely because the session is busy or its timestamp looks recent.       | `AutomataEngine.start` reconciles the exact queued or taken `message_id`. Unrelated active work remains untouched.                                                                                                                                                                                                                                                                        |

Runner schema generation **23** adds nullable `runner_plans.wait_context` through the existing installer. No plan, attempt, task, artifact or history row is replaced. No workflow state, proof gate, timeout or polling loop was added. The state transitions still use `lifecycleMachines` and `lz_runner_transition`.

## Checks

- Native runner/cleanup, current-context upgrade, lifecycle and startup-installation tests: **75 pass**.
- Wider runner/review/Automata engine selection: **197 pass** before the final archive guard; cancellation/takeover selection: **33 pass**.
- Restart regression: a fresh runtime clears the background wait despite changed display wording, then verifies the same attempt. No replacement worker or human resume.
- Pinned native test: an idle foreground with delegated shell work has no completion outcome until its result is consumed; the final response remains `FINAL`.
- `bun run verify` passes with 122 existing warnings. Pinned native suite: **26 pass, zero fail**, including the runner job-result case.

An existing `runtime-worker-observation.test.ts` case, `the plan machine refuses accepted plan + retry with its state and options`, expects a different refusal string. It also fails against an untouched `c82f56f70` source archive. It is not weakened or removed. Baseline log: `/private/tmp/lz-state-existing-retry-failure.log`.

## Regular Desktop activation

Committed as `a935c4fd`; `bun run build:server` passed. Regular Desktop loaded Tasks with eight open items and kept the existing provider-choice form. No window reload or separate Desktop instance was used.

Read-only checks before/after activation showed **269 plans, 331 tasks and 334 attempts** in both observations. `wait_context` and `runner_plan_wait_reset` are installed in the live database. No direct SQL repair or model-route change was made.
