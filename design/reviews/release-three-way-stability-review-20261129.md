# Release three-way stability review, 2026-11-29

Independent review; production code, Git state, settings and workers untouched. Snapshot 15:20Z.

| Layer                | Identity                                                                                                                                                                                |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Release              | v0.2.1, published 2026-11-28T17:07:32Z, tag object `d8a67bd200c6fae4a3307584887955fe2275777d`, commit `74ccd4a6c51904119c02c430fa1615eb11e84746`                                        |
| Merge base           | `74ccd4a6c…`, the release commit itself: main is 310 commits ahead, 0 behind                                                                                                            |
| L2, committed main   | `8981c6858586d8d12d4896e1cd682b92bfd8c529` = `github/main`                                                                                                                              |
| L3, working tree     | `git diff HEAD` sha1 `16a518b991e114376c54db1a6ee2d894df8218a3`. At 14:20Z it was `84ce9bc8…`; the stream, audit, effort and decision-worker lifetime edits came after                  |
| R, repair (unmerged) | `fix/retained-failed-check-resume-r1` at `fcaefe6fe5b24df364122ffacf1ba2bc3ecbb36a`. Its worktree is detached at `25004d2fd` (a baseline checkout) and clean; the branch holds the work |

**M** = run here, on `git archive` copies with each layer's frozen lockfile. **S** = read from source.
The reboot removed the first copies; every M result was rerun afterwards. Not live evidence.

## Corrections on main

| Commit      | Covers                                                             |
| ----------- | ------------------------------------------------------------------ |
| `e1134b4cb` | M1: siblings prepare concurrently, are admitted in candidate order |
| `016417f5b` | H5: three history reads use the integer keys                       |
| `6eeb850b7` | Stale assertions (below)                                           |
| `268e8bec8` | B1, B2, H1, M2, and one defect found while testing them            |

| Item | Correction                                                                                                                                                                                                                                    |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1   | Owner recovery and commands no longer read the home's branch. It is checked when a shared attempt starts or moves there, and held with a notice. A removed home falls back to the canonical project for Git reads and a replacement Architect |
| B2   | Isolated attempts and the combined artifact use the submitted base. A previous attempt, landed prerequisites or a selected target still supply newer source                                                                                   |
| H1   | A moved target head holds nothing. Dispatch and finish check that it contains its selected base; plan landing proves the artifact is contained. A rewrite still needs reconciliation                                                          |
| M2   | Two holds deleted (finish needs no home; tasks on different targets combine on their shared base). The third has a family: `integration-target`, `reconcile`, `cancel`                                                                        |
| New  | Prerequisite rows were compared with the home directory, so a dependent task in a feature home never started. Fixed and tested                                                                                                                |

**Tests.** `test/plan-workspaces/home-independence.test.ts`: 11 of 12 original cases failed before; all 13 pass
(the twelfth is the refusal that must stay; one was added later). A new unit test caught an ordering bug in my first M1 version.
On an archive of `268e8bec8` with its lockfile: `bun run verify` and the server build exit 0; 241 of 243 pass in
27 files. The 2 failures also fail on v0.2.1. An earlier full runner pass (1,340 tests) had 5 failures: one was M1,
fixed afterwards; three fail on v0.2.1; the fifth is "disposed follower Start" below. Every earlier counterexample
now matches v0.2.1.

| Formerly red test                                                                                      | Class                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| advanced shared checkout (2), history text ids, hold families, sibling order (4), reviewed fulfillment | Product; now pass unchanged                                                                                                                          |
| dispatched cross-plan dependents; missing retained tables; adoption baseline                           | Stale; updated                                                                                                                                       |
| `target.test.ts` "Integration target is stale" on a forward move                                       | Pinned the H1 gate; now asserts the update and the unchanged lineage head. The rewrite refusal is kept                                               |
| disposed follower Start                                                                                | **Not fixed.** v0.2.1 reopens the store after close too (traced: `hasFallowConfig` in `startTask`); its assertion read a property that did not exist |

**Remaining.** The XState writer's merged commits record B3, H2, H3, M7 and M8 (`0cfe1f566`) and H4 (`99840e38b`)
as repaired; of these I rechecked only M7. M4 and M5 are fixed below. Still open: M3, M6, "disposed follower Start",
the uninstalled host patches and service heap attribution. Nothing was reloaded by this review. The layers and
findings below describe the reviewed snapshot.

### Recovery follow-ups (M4, M5)

Reviewed and corrected the uncommitted patch. Kept: the five-minute cadence, and concerns bound to the exact
worker rather than the coordinating Architect.

| Fault in the patch                                                                          | Correction                                                                                                                                             |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| M4: a condition returned every 5 minutes with nothing new                                   | It returns on that cadence once the task recorded worker progress, a task transition or a new attempt after the decision. A promised time is unchanged |
| M5: a task-wide or Architect-recorded concern was lost after a new attempt                  | The task's attempts are read. A rule over one attempt still ends with it                                                                               |
| M5: an Architect's concern returned under a second id                                       | A follow-up is the next version of its own concern                                                                                                     |
| An Architect's concern named like a firing rule never returned                              | Follow-ups are read after the rules record                                                                                                             |
| An 8,000-character condition overflowed the reason; the throw also skipped recovery bundles | Reason fits the stored bound; one evidence entry is cited. The full text stays on the decision                                                         |

The new tests ran against the original patch: 7 fail. Corrected: 89 pass in 11 files on a clean copy; `bun run verify`
and the server build exit 0. Not exercised live.

### Second decision on a concern version

Seen in Desktop: an Architect decided again on an old worker's concern after a takeover and got
`UNIQUE constraint failed: recovery_concern_dispositions … version`. The history was append-only in name; the table
allowed one decision per concern version.

- `recovery-handoff` generation 2 drops that constraint and adds an explicit `sequence`. Old rows are copied in the
  order they were made, and the table's queue trigger is reinstalled. It runs once, in the existing startup transaction.
- The newest decision holds: `readConcerns` lists newest first; the detector reads only the latest for acknowledgement
  and follow-up. Earlier decisions stay. "Is it decided" readers (open concerns, retention) were already correct.
- Unchanged: `requestID` replay and conflict, exact source binding, and that only the plan's current owner decides. A
  reused `dispositionID` now returns a conflict instead of a raw SQL error.

Tests: the Desktop error reproduces on `15c96764f`'s source; 4 new tests fail before and pass after, covering takeover,
renewal and upgrade. 250 pass in 37 files on a clean copy; `bun run verify` and the server build exit 0. A database
written by v0.2.1 with one stored decision upgrades through the startup path and reopens unchanged. Production data
was not touched; it upgrades at the next activation, after which an older plugin copy cannot install this module.

### Queue review across owners

Confirmed in `requestQueueReview`: it asked only the first listed plan's owner, and treated the project's waits as one
unit. A busy or asking owner held every other owner's review, and so could any running check or worker.

- Each current owner is asked about its own plans' waits, in one notice, in the existing priority order. The same
  outbox, cadence, pause and busy/question/permission rules apply per owner.
- An owner whose session cannot be read holds only its own waits; the tick still reports the error.
- Another owner's worker or check holds a review only where a wait depends on it, directly or through other waiting plans.

6 of 7 new tests fail before (the pause control passes) and all pass after; 199 pass in 16 files on a clean copy, and
`bun run verify` and the server build exit 0. Idle reads per tick stay inside the existing test's bound (69). A prerequisite held by one owner is still reviewed by the waiting owner too. Not exercised live.

### M7 is closed

`0cfe1f566` already gives a running takeover's wait the review-needed state, so an idle Architect is asked whatever
its other workers do. My earlier "part of M7 remains" was wrong: it missed that commit. No product change was needed.

One test adds the exact case: same owner, takeover on one plan, busy worker and then a running check on another. It
also keeps these quiet: a plain queued wait, a busy or asking Architect, a pause, and a check of the takeover's own
plan. It passes on main and fails with that state removed. 63 pass in 5 files on a clean copy; `bun run verify` and
the server build exit 0. Not exercised live.

## Verdict

Do not reload yet. B1, B2 and B3 can stop work, change what is accepted, or start a worker in a broken
workspace. B1 and B2 are in committed main; B3 is only in R.

**"Fails on the main baseline too" was not a safe comparison.** I ran 18 named tests from past failure
lists on both layers: release 3 fail, main 14 fail. Eleven pass on v0.2.1 and fail on main. See
"Test triage".

## Blocking

### B1. A branch switch silently stops plans (L2 and R, introduced by `49d7c00bf`) — M

`observePlanWorkspace` requires a saved home to stay on its recorded branch, even for isolated plans.
`ensureArchitectOwner` calls it, and so do 10 commands (`PLAN_WORKSPACE_COMMANDS`).

| Input (isolated plan, home on `main`)                                  | v0.2.1                     | L2                                                                                        | R       |
| ---------------------------------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------- | ------- |
| Worker finished, owner archived, user runs `git switch -c user-branch` | accepted, notice delivered | plan `running`, attempt `running`, outbox empty, one `PLAN_STEP_FAILED`; nothing verified | same    |
| Same switch, owner live, `run`                                         | dispatched                 | refused "unavailable or mismatched"                                                       | same    |
| Same switch, worker lost, `retry`                                      | retrying                   | refused                                                                                   | not run |

- `PlanStep.step` throws before effects, attempts and verification. `OutcomeDelivery.architect` catches
  the same error and leaves notices queued (S). Any throw here has no hold and no notice.
- `resume`, `reconcile`, `settle-startup` and `amend-scope` are gated too, so repair commands are refused (S).
- Plans saved by v0.2.1 have no `home` and are unaffected.

**Fix.** Finding an owner and reconciling existing attempts must not depend on the home's branch. Check the
branch only where it is used: shared-mode dispatch and shared finish. Drop the observation from commands
that do not read the home. Where it does apply, hold with a notice.

### B2. A plan's base floats to whatever HEAD is now (L2 and R, `49d7c00bf`) — M

`sourceBaseline` and `resolvePlanFinishSource` use `home.head` unless `sourceMode` is
`explicit-baseline`. A baseline equal to HEAD at submission, and every v0.2.1 plan, is not "explicit".

| Input                                                               | v0.2.1                           | L2                                                                            |
| ------------------------------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------- |
| v0.2.1-shape plan pinned to `b309dc55`; checkout advances; dispatch | base `b309dc55`                  | base = new HEAD                                                               |
| Isolated plan; user commits `UNRELATED.txt` during the work; finish | plan artifact excludes it        | plan artifact **contains** it                                                 |
| Shared plan; checkout advances after accept                         | verified in an isolated worktree | the user's later commit becomes the artifact; check runs in the live checkout |

Effect: an unrelated commit enters the accepted artifact and can fail the combined check. Two release
tests assert the opposite and are red. Contributor contracts do not document the change.

**Fix.** Honor the submitted `baseCommit` (no-home plans always), and do not infer "floating" from equality
at submission. If floating is wanted, it is an owner decision: document it and change those tests.

### B3. `reconcile` starts a worker in a worktree whose setup failed (R only) — M

`commandReconcile` changes every uncertain effect to `intended`. `reconcileWorktreeEffect` applies its
"typed native failure … can never be promoted" rule only while `uncertain`.

```text
native create: directory made, then typed OperationError "Setup command failed"
reconcile      L2: blocked, refused
               R : worktree completed, session created, prompt sent, worker running
```

The fixture leaves the directory behind; whether OpenCode 2.4.2 does was not checked.
**Fix.** Keep the rule for `nativeFailure` in either state when a directory is present. Re-creating an
absent one is correct (also tested). Do not restore a general refusal.

## High

| #   | Layer          | Finding                                                                                                                                                                                                                                                        | Evidence                                                                                                 | Fix                                                              |
| --- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| H1  | L2 `094cb9563` | Fingerprint gate: a selected target whose branch moved at all holds dispatch, prerequisites and plan integration until someone "explicitly reconciles its observed head" (`currentSelectedTargetHead`, `managedTaskPrerequisiteTarget`, `planIntegrationHead`) | M: one empty docs commit → dispatch throws. Other two S                                                  | Re-read the head and prove the needed containment against it     |
| H2  | R              | F4 is not crash-safe: `releaseSettledHold` runs only when the same step found an unresolved effect                                                                                                                                                             | M: settled prompt + its hold → blocked after 5 ticks; settled session, preparing → attempt **cancelled** | Run the release whenever a blocked reason names a settled effect |
| H3  | R              | Lost worktree response when the directory and Git entry exist but the native list omits it: a second, collision-named worktree is created and the first is unrecorded                                                                                          | M with an empty list; whether native omits it is H                                                       | Check Git and the reserved path too, as the F2 table says        |
| H4  | L3 + R         | Takeover activity reads `policy.takeover.architectSessionID`. R's F9 moves ownership without updating it, so Tasks follows the archived Architect                                                                                                              | S, both sides                                                                                            | Use the plan's current owner when the recorded one is gone       |
| H5  | L2             | Three history queries filter on text `plan_id` (`worktree-cleanup.ts:69`, `integrations/store.ts:171,220`). Results stay correct; text indexes are dropped once keyed, so cleanup scans history                                                                | M guard test red; cost not measured                                                                      | Use `planIs` / `planJoin`                                        |

## Medium

| #   | Layer | Finding                                                                                                                                                                                                                                                                        |
| --- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| M1  | L2    | Sibling admission order is random (M: 3 of 5 runs reversed; v0.2.1 0 of 5) because Git reads now precede admission. Affects attempt order, and leaves a sibling unstarted if the first fails. Start order should follow candidate order                                        |
| M2  | L2    | Three new holds ("Plan workspace unavailable", "Plan tasks select different integration targets", "Plan integration target unavailable") have no hold family. They get fallback `reconcile`/`cancel`; `reconcile` cannot fix the latter two and is refused by B1 for the first |
| M3  | L2    | Scope-instruction key changed from `lazers-scope-<attempt>-<hash>` to `lazers-scope-<attempt>`. A worker live across the upgrade keeps its older, wider entry beside a later narrowing (S)                                                                                     |
| M4  | L3    | Condition follow-ups return every 5 minutes instead of 2 hours; each re-recorded condition costs another Architect turn                                                                                                                                                        |
| M5  | L3    | `followUps` misses a task-wide concern once a newer attempt is latest, and re-raises a manually recorded concern under a second id (`concernIDFor`) (S)                                                                                                                        |
| M6  | L3    | `currentActivity` now refreshes on every `runner_attempts` write, including each worker tool call (S; rate not measured)                                                                                                                                                       |
| M7  | R     | F8 wakes an idle takeover Architect only if no project worker is busy, unless another plan is blocked (`requestQueueReview`) (S)                                                                                                                                               |
| M8  | R     | F6 rolls a renewal back if the successor's model or route no longer matches, so a user's model change in that window returns plans to the predecessor (S)                                                                                                                      |

## Test triage

The 11 that pass on v0.2.1 and fail on L2; 9 of the 10 rerun on R still fail.

| Test                                                                                                                                     | Class                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| completed shared plan … advanced shared checkout; reconciliation retains legacy advanced-checkout receipts                               | Product: B2                                                                              |
| no statement filters or joins a history table                                                                                            | Product: H5                                                                              |
| every literal hold reason maps to a family                                                                                               | Product: M2                                                                              |
| lost worktree creation response; newer partial result; repairing one parallel branch; independent isolated branches (passed on L2 rerun) | M1: first directly; others consistent with it and intermittent                           |
| reviewed fulfillment prevents retry                                                                                                      | A refused command now writes one transition (2 → 3); likely `PLAN_HOME_OBSERVED`         |
| missing retained tables                                                                                                                  | `inspectPlan` installs Code Review schema when absent; production installs it at startup |
| adoption baseline                                                                                                                        | Stale test stub                                                                          |

Fail on both: "bounded native fallback", "reviewed combined merge", "durable outbox". "Dispatched cross-plan
dependents" also passes on v0.2.1 and fails on L2, but is stale: `f5a7d6db4` deliberately queues instead of refusing.

## Known unresolved, attributed

| Item                                              | Attribution                                                                                                    |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `streamSignal` recreates a controller after close | New since v0.2.1 (`04c30207d`). L3 fix: its 4 tests fail on L2, pass on L3                                     |
| `openStream.move` waits forever on `post` = 0     | Predates v0.2.1 (the test fails there too). L3 fix, plus a pool-shutdown reply: 2 tests fail on L2, pass on L3 |
| Host session-observer and request-queue patches   | Uninstalled OpenCode defects. Not introduced here, not fixed here                                              |
| Service heap (2.08 GB sample)                     | Unattributed: the only dump was zero bytes. The L3 worker-lifetime fixes are not shown to explain it           |

## Confirmed improvements

| Change                                                                                                            | Support                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L2 retained repair resumes from current facts; no historical proof, v3 marker or candidate fingerprint gate found | M: its continuation suites pass                                                                                                                            |
| L2 transactional upgrade of a v0.2.1-written database, twice                                                      | M: no table or row count lost, no generation drift, 26 ms then 3 ms. Small fixture, not a real database                                                    |
| R F1, F2, F4 (normal path), F5, F6, F7, F9                                                                        | M: 158 of 159 across 8 files; the one failure is the stale test above                                                                                      |
| L3 2.4.2 alignment                                                                                                | M: typecheck clean                                                                                                                                         |
| L3 stream, decision, effort and fallow lifetimes                                                                  | M: 28 of 28. S: late exits cannot fail a successor request                                                                                                 |
| L3 renewal no longer invalidates a concern; takeover shows its Architect                                          | M: 54 of 54 (but see H4)                                                                                                                                   |
| L2 single event subscription, fold providers, capacity queue                                                      | S: no stall found; `src/core`, `src/host-sessions` tests pass. A subscription that never fails and never delivers is undetected. Not a proven leak closure |

R's `uncertain -> intended` is a current-authority retry, not a returned proof gate: the Architect asks, the
host is observed, and busy, foreign and waiting workers stay protected (M).

## Order

1. B1, B2 on main. 2. B3, H2, H3 in R, then merge and recheck. 3. H1, H4, H5. 4. Merge L3's stream and worker
   fixes. 5. Compare the red list with **v0.2.1**, not main; classify anything new.

## Not covered

Full suites, GUI bundle, Desktop, live service, heap, real-database upgrade, downgrade, and OpenCode's own
id-idempotency claim. Code Review (the largest addition), its WASM providers, Radar and Trajectory GUI were
not line-reviewed. F3 and F8 have no separate probe here. R and L3 may move: recheck the merged main
against these tables.
