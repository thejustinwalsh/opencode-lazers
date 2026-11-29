# LZ-299 hierarchical capacity: integration review

Auditor review of composed candidate `5a012f602` (main `edcdcce23` + implementor artifact
`830ca0767`) in the native worktree `lz299-integration-review`. Review fixes sit on top of
`5a012f602`; the runtime repair `b6ab742e7` and main `933fb5ccf` (which contains `f83618092`) were
then merged with signed merges. Final tested head: see "Final composition".

## Findings and actions

| #   | Finding                                                                                                                                                                                                                                                                                                                                                                      | Evidence                                                                                                                                                                                                                                                                                                | Action                                                                                                                                                                                                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Runtime-regressions failure (LZ-299-introduced).** `runtime-dependencies.test.ts` "cancelled same-plan prerequisites no longer hold their descendants" fails intermittently (`queued` instead of `running`).                                                                                                                                                               | Composed tree: 1 of 3 isolated runs failed. Clean `edcdcce23` (git archive): 0 of 6 failed.                                                                                                                                                                                                             | Fixed in `942de4cfe`.                                                                                                                                                                                      |
| 2   | **Scheduler self-wake loop.** `registerWorker` subscribed `core.wake()` to every write on capacity tables. Each steady pass rewrites `runner_attempts` (an UPDATE that changes nothing) and, when saturated, the queued admission's `updated_at`. That write wakes the next pass, so the scheduler re-runs continuously while any attempt is active, even with no limit set. | Probe: one steady tick emits `runner_attempts` (no limit) or `runner_attempts,delegated_agent_admissions` (limit 1). Red test: 3 wakes in 3 steady passes.                                                                                                                                              | Fixed in `ec7a42f14`.                                                                                                                                                                                      |
| 3   | **Capacity-queued turn treated as a stalled worker** (advice P2-2). A resumed turn blocked in `waitForRunnerSession` stays busy with no progress. After one window it is interrupted; after two, the plan is held.                                                                                                                                                           | Red test `runtime-capacity-stall.test.ts`: interrupt sent, plan `blocked`.                                                                                                                                                                                                                              | Fixed in `b27b9d39e` and `f285b5caa`.                                                                                                                                                                      |
| 4   | Advice-3 P0: a dead owner leaves a native admission `admitted` with `session_id NULL`.                                                                                                                                                                                                                                                                                       | `releaseDeadNativeOwners` covers it and marks the row `released`. The regression test "process loss releases unbound native admissions but retains bound children" fails when the SQL is narrowed back to `state='queued'` and passes as shipped.                                                       | No change needed; already covered.                                                                                                                                                                         |
| 5   | Generation 1→2 reinstall.                                                                                                                                                                                                                                                                                                                                                    | `installSchema` only adds: `CREATE … IF NOT EXISTS`, plus a guarded `ADD COLUMN root_key`. Startup backfills the root of queued and admitted runner rows.                                                                                                                                               | Added characterization test `96cb7d085`: a generation-1 table keeps its admitted and queued rows, gets root keys and moves to generation 2. Two starts are idempotent.                                     |
| 6   | Out-of-scope `assertAction(…, resources)`.                                                                                                                                                                                                                                                                                                                                   | The default stays `[repository.projectDirectory]`. The capacity stream checks the selected project paths, physical root, or `*` for global. This matches the RPC `assertCapacityPermission`. Session eligibility is still checked against the serving project. Access is not wider than the RPC grants. | No change.                                                                                                                                                                                                 |
| 7   | Out-of-scope allowlist removal.                                                                                                                                                                                                                                                                                                                                              | The removed line was the old unpaged dead-owner query; the paged replacement passes `unbounded reads`.                                                                                                                                                                                                  | No change.                                                                                                                                                                                                 |
| 8   | Consumer contract had two H1s after the naive merge.                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                                       | `56002944a`: one H1 with an index table, and setup and capacity as H2 sections. Admission and wake text now matches findings 1 and 2. The `projects-ref.ts` header notes that capacity checks the session. |
| 9   | **Worker permission widening (decision for Architect).** `registerWorker` drops `{subagent: deny}` for workers. Owned Implementors/Auditors can now start native helpers, counted against capacity. The attempt policy string still says "delegation forbidden" (`dispatch.ts`). The contributor contract was updated to "admits scheduler-owned native helpers".            | Source review.                                                                                                                                                                                                                                                                                          | Not changed. Bound helpers inheriting a root need this, but it is an authorization change.                                                                                                                 |
| 10  | Cross-process/unloaded-project head of line. With `globalSlots` set, an eligible queued runner request from a project with no loaded runtime still goes first in the shared order, so later requests behind the same global ceiling wait until that project dispatches it.                                                                                                   | Source review. Finding 1's fix removes this whenever no global ceiling is set.                                                                                                                                                                                                                          | Remaining gap (owner policy).                                                                                                                                                                              |
| 11  | Composition with main fixes.                                                                                                                                                                                                                                                                                                                                                 | `d480475f4` (webgpu settings cache) does not touch capacity settings. `3b6f2f9c4` (question/approval wake) is independent of capacity wake paths. The event-hub and native-events suites pass.                                                                                                          | —                                                                                                                                                                                                          |

### Diagnosis of finding 1 (runtime-regressions)

- Cause: `src/runner/capacity/admissions.ts`, `tryAdmitQueued`. It required
  `nextEligibleAdmission(db) === requestID`, meaning the request had to be the global queue head. It required this even
  when no applicable ceiling was set. Base `49d7c00bf` `canAdmit` returned `true` when `limit === null`.
- Trigger: `plan-step.ts` queues the selected tasks `b` and `c`, then dispatches both with `Promise.all`. If the
  younger request reaches `admitRunnerInTransaction` first (`dispatch.ts:514`), it gets `waiting`
  and its node stays `queued`.
- Wider effect: this broke the no-limit compatibility acceptance. It also let one project's unadmitted head
  block unrelated projects.
- Fix: a request is admitted when all its scopes have room and no earlier _eligible_ queued request
  competes for one of its _limited_ scopes:
  - any earlier eligible request when `globalSlots` is set;
  - one in the same project when the project `limit` is set;
  - one on the same root when that root has a ceiling.

  Priority still holds among requests that share a ceiling.

- Red-first tests:
  - `delegated-agent-capacity.test.ts` "with no limit set a later request does not wait behind an older queued request";
  - `test/delegated-capacity/hierarchical.test.ts` "an unadmitted queue head competes only for the limited scopes it shares". It fails without the fix.

### Fix details for findings 2 and 3

- 2: `DelegatedAgentCapacity.wakeSignature()` → `capacityWakeSignature(db)`. The signature is the admission
  state counts (one aggregate row), the active runner and native count, and the stored capacity ceilings.
  `roles.ts` `wakeOnCapacityChange` wakes the scheduler only when the signature changes.
- 3: `attempt-advance.ts` `lastWorkerProgressAt`:
  - A queued runner admission for the attempt returns `now`: waiting is not stalling.
  - An admitted row's `updated_at` (admission time) opens the window.
  - The runtime now gives capacity its own clock.
  - Startup backfill keeps `updated_at` unless it revives a row (`f285b5caa`). Without that, the restart test
    "the stall window runs from durable facts…" failed.

## Commands and results (final tested commit `f285b5caa`)

- `bun run verify`: pass (fmt, lint, unbounded reads 203 listed, typecheck clean).
- `git diff --check`: clean.
- `bun test --timeout 120000 src/runner/capacity/ test/delegated-capacity/ src/runner/delegated-agent-capacity.test.ts src/runner/roles-capacity.test.ts src/runner/roles-runner-capacity.test.ts src/projects/settings.test.ts src/projects/rpc.test.ts src/projects/overview-store.test.ts`: 73 pass, 0 fail.
- `bun test --timeout 120000 src/runner/runtime-capacity-pause.test.ts src/runner/scheduler-coordinator.test.ts src/runner/runtime-continuation.test.ts src/runner/runtime-dependencies.test.ts src/runner/runtime-cleanup.test.ts src/tasks/schedule/ src/runner/runtime-capacity-stall.test.ts src/runner/runtime-worker-observation.test.ts src/runner/roles.test.ts`: 219 pass, 0 fail.
- `runtime-dependencies.test.ts` alone: 6 of 6 clean after the fix (1 of 3 failed before). Together with continuation and capacity-pause: 3 of 3 clean.
- `bun test --timeout 120000 src/projects/ test/projects-settings/ src/streams/ src/core/event-hub.test.ts src/core/native-events/ src/planning/`: 463 pass, 1 fail. The failure is `src/planning/prompt.test.ts` "hand-run script's output byte-identical" (hash mismatch). It fails the same way on the clean `edcdcce23` archive, so it predates this change and is unrelated to LZ-299.
- `bun run build:server`: built. `bun run build:gui`: GUI bundle evaluates.
- `lz-fallow-audit` (working tree): clean, verdict pass (0 errors, 0 warnings, 18 inherited).
- `lz-fallow-report` inspection runs (advisory): before `0d7766cd-7f53-4c0d-b6b5-7f136a8fce4a`, after
  `dbc092dd-9eb2-4ee9-b89c-019ab55f56ac`. Dead code 23→23, duplication 4→4, health findings
  4872→4875, architecture 5→5.

## Runtime repair `b6ab742e7` compared with finding 1

The repair (`src/runner/capacity/runner-dispatch.ts`, `dispatch.ts`, `plan-step.ts`) has
`dispatch` return `admitted`/`waiting`/`stale`. After the concurrent `Promise.all` it retries each
`waiting` candidate once, in candidate order, but only if some peer was admitted.

- **It hides the cause instead of fixing it.** With finding 1's fix reverted and the repair present,
  `runtime-dependencies.test.ts` passed 6 of 6. Both capacity-level regressions still failed:
  - "with no limit set a later request does not wait behind an older queued request" (a native helper
    with no limits waits behind an unadmitted runner);
  - "an unadmitted queue head competes only for the limited scopes it shares" (another project's
    head blocks).

  Strict global head-of-queue admission, the actual cause, is fixed only by `942de4cfe`.

- **Still useful alongside the fix, so both are kept.** When two requests share a _limited_ scope,
  `942de4cfe` keeps strict priority, so a younger request that arrives first must wait. The repair
  admits it in the same pass once the older peer has been admitted, instead of waiting for the
  capacity wake. Admission still goes only through `tryAdmitQueued`, so there is one authority and
  priority is unchanged.
- **No double admission and no loop.** The retry runs at most once, sequentially. It reuses the
  same durable request ID, and `dispatch`'s fenced transaction rechecks plan revision, body and node
  state, so a candidate already admitted cannot be admitted again. There is no timer and no second
  queue.
- The repair shipped no test. `49efb065a` adds `runner-dispatch.test.ts`: one ordered retry after
  a peer admission, and no retry when no peer was admitted.

## Final composition

`f3739477b` = review fixes + signed merge of `b6ab742e7` (`dea9feba6`) + test `49efb065a` + signed
merge of main `933fb5ccf` (contains `f83618092`). Both merges were conflict-free. Local `main`
has since moved to `d5138a19f`, which is not merged.

Checks on `f3739477b`:

- `bun run verify`: pass. `git diff --check`: clean.
- Task capacity, settings, RPC and overview tests: 75 pass, 0 fail.
- Runtime/schedule set (capacity-pause, scheduler-coordinator, continuation, dependencies, cleanup,
  `src/tasks/schedule/`, capacity-stall, worker-observation, roles): 219 pass, 0 fail.
  `runtime-dependencies.test.ts` alone: 3 of 3 clean.
- Composition (`src/projects/ test/projects-settings/ src/streams/ src/core/event-hub.test.ts
src/core/native-events/ src/planning/`): 464 pass, 1 fail. The failure is the same
  `prompt.test.ts` hash test, which also fails on `edcdcce23`.
- `bun run build:server`, `bun run build:gui`: pass.
- `lz-fallow-audit`: clean (0 errors, 0 warnings, 25 inherited). `lz-fallow-report` final inspection
  `9b29cd75-4339-4924-9634-12c52b5f2c93`: dead code 23, duplication 4, architecture 5.

## Follow-up (user decisions) and final composition

- `910b376ec`: workers denied native `subagent` (finding 9).
- `18130e325`, `81384693e`: an unloaded project's queued head no longer blocks other projects (finding 10).
- `3d686fed9`: signed, conflict-free merge of main `d5138a19f` (brings LZ-290). Local `main`
  is now `8498cce36` and is not merged.

Checks on `81384693e` (merge `3d686fed9` + the refactor):

- `bun run verify`: pass. `git diff --check`: clean.
- Capacity, settings, RPC, overview and roles tests (`src/runner/capacity/ test/delegated-capacity/
delegated-agent-capacity roles-capacity roles-runner-capacity roles settings rpc overview-store`):
  78 pass, 0 fail.
- Runtime/schedule set (capacity-pause, scheduler-coordinator, continuation, dependencies, cleanup,
  `src/tasks/schedule/`, capacity-stall, worker-observation): 217 pass, 0 fail.
- `src/projects/ test/projects-settings/ src/streams/ src/core/event-hub.test.ts
src/core/native-events/ src/planning/` (includes the planning exemption test): 464 pass, 1 fail.
  The failure is `prompt.test.ts` output-hash, which also fails on clean `edcdcce23`; it is not
  fixed here.
- `bun run build:server`, `bun run build:gui`: pass. `lz-fallow-audit`: clean.

## Remaining gaps

- `project_presence` reflects the one supported service process per database. A loaded project
  whose scheduler is stuck still holds its place, as before.
- The interim diagnosis could not be posted through `lz-report-progress`, because it needs an assigned worker session.
- Local `main` `d5138a19f` (newer than `933fb5ccf`) is not merged.
