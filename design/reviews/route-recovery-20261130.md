# Explicit native route recovery

Current composed-candidate results and activation requirements are in
[`route-recovery-composed-20261130.md`](route-recovery-composed-20261130.md).
The earlier unmerged-305 restriction and standalone red receipts below are historical.

Direct registered Auditor recovery; no replacement task or plan.

## Delivery boundary

Native worktree: `/Users/tjw/Documents/ChatGPT/opencode-lazers.worktrees/auditor-route-recovery`.
Base: `4e217901d5527e811a41362f8cd4307c8bb5773f`.
Implementation commits: `0144da6c335364417d3a7a887cff85c54c5024ad`,
`11a2fbb2c3619beb5e0adc7fdeb773bbfea49f7c`.
Both have verified configured Justin Walsh signatures. No Root edits, build,
reload, push, form dismissal, dispatch, integration, or live model change was performed.
The later Root/main changes and its uncommitted files are not this Auditor's work.

## Decision log

| Finding                                                                                                        | Common cause                                                                                  | Repair                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CommandInput` had no model amendment; Auditor dispatch uses `plan.model` when it bypasses persona resolution. | A sticky admission snapshot is not necessarily an explicit user selection.                    | `change-model` revises the future plan selection and records the prior selection kind and route.                                                                                                                                   |
| Terminal continuation, prompt admission and retained-repair bindings checked the original attempt route.       | Admission provenance doubled as the current execution route.                                  | Keep admission policy immutable; resolve the current route from completed, same-attempt native-switch effects. Bind a retained repair's historical authorization when its route changes.                                           |
| Managed review resume keeps the existing session's old model.                                                  | Reusing the session correctly preserves ownership, but there was no explicit route amendment. | A stopped review's `change-model` updates only that owned session's route; ordinary resume reuses its review ID, session and worktree.                                                                                             |
| Native mutation can commit before its acknowledgement fails.                                                   | A thrown request is not a negative receipt.                                                   | Persist intent in existing `runner_effects`, read back ownership, terminal input, quiescence and target route, and commit the amendment with its command receipt. Exact replay observes an unfinished switch without resending it. |

There is no new store, schema migration, scheduler loop or state machine.
Existing effect lifecycle transitions govern intended, uncertain and completed
switches. Plan/task/review execution state is not advanced by a model amendment.
No task mappings, persona assignments or current project mappings are rewritten.

Native delivery uses the pinned public Effect API:

```ts
ctx.session.switchModel({
  sessionID,
  model: { providerID, id, variant },
})
```

Both native delivery and reconciliation require the exact project, owner
metadata, worker role, session, workspace and terminal input. Busy work, pending
input, permissions, forms, shells, children, pending jobs and unstable
observations refuse delivery. An intentional cancellation is not overridden.
Detailed native observations use `{ messages: true }`, because metadata-only
reads do not include the current input.

## Architect controls after integration and loading

Inspect the current plan body and model first. Use fresh request IDs for distinct
changes; reuse the exact request after an ambiguous result.

```ts
const sol = { providerID: "openai", id: "gpt-6.1-sol", variant: "high" }

// Future dispatch only: applies to an old explicit override OR an admission snapshot.
await tools["lz-plan-command"]({
  requestID: "user-authorized-sol-plan-<unique>",
  planID,
  action: "change-model",
  expectedModel: inspectedPlanModel,
  model: sol,
  reason: "Justin explicitly authorized replacing affected Anthropic routes with Sol high",
})

// Exact stopped isolated attempt: no replacement attempt/session/worktree.
await tools["lz-plan-command"]({
  requestID: "user-authorized-sol-attempt-<unique>",
  planID,
  action: "change-model",
  taskID,
  attemptID: exactLatestAttemptID,
  expectedModel: inspectedCurrentAttemptRoute,
  model: sol,
  reason: "Justin explicitly authorized Sol high for this retained worker",
})

// Separately continue that same retained worker. The existing dispatch pause remains.
await tools["lz-plan-command"]({
  requestID: "continue-retained-<unique>",
  planID,
  action: "resume",
  taskID,
  attemptID: exactLatestAttemptID,
  reason: "Continue the same retained work on the explicitly authorized route",
})

// Exact stopped managed review; no new round is started by this call.
await tools["lz-integration-review"]({
  requestID: "user-authorized-sol-review-<unique>",
  action: "change-model",
  reviewID,
  expectedModel: inspectedReviewModel,
  model: sol,
  reason: "Justin explicitly authorized Sol high for this retained Auditor",
})
await tools["lz-integration-review"]({
  requestID: "continue-review-<unique>",
  action: "resume",
  reviewID,
  reason: "Continue this same review and worktree on Sol high",
})
```

Apply the plan amendment to `e0837a68-c752-46bd-94d7-a134a9dd8c65` and
`745d246b-65bd-4225-9368-b5946ffd180e` only after inspecting their current routes
and states. The first plan's failed LZ311/LZ313 attempts need their **actual latest
attempt IDs**, not task IDs. Its credit pause must remain. The stopped review
IDs supplied for recovery are `a4a8f465-c7fb-41f3-8432-315b65333e20` and
`5ed4a634-a26b-4ee4-bd61-b22dab82ba93`; inspect their current native facts before
using the controls. This note does not authorize new product dispatch.

If a switch remains `model-change-uncertain`, do not create another request or
resume past it. Replay the exact request after inspecting native facts. A target
readback settles a committed-but-unacknowledged mutation. If the target cannot
be proved, intent stays unresolved; the control does not guess failure or resend.
The public native API has no compare-and-swap model mutation: guards are fresh
pre/post observations, not an atomic host lock against independent native edits.

## Changed files

The owning command and continuation boundaries are in `src/runner/schema.ts`,
`plan-commands.ts`, `command-pipeline.ts`, `continuation-preparation.ts`,
`interrupted-continuation.ts`, `commands-recovery.ts`, `worker-preparation.ts`,
`worker-observation.ts`, `attempt-settlement-observation.ts`,
`retained-repair-preparation.ts`, `retained-repair-records.ts` and
`retained-verification-preparation.ts`. New modular pieces are `attempt-model.ts`,
`plan-model-change.ts`, `model-change-effect.ts`, and `owned-model-switch.ts`;
`host.ts` and `native.ts` expose the native adapter.

Managed review changes are in `integration-review/contract.ts`, `execution.ts`,
`model-change.ts` and `runtime.test.ts`. New tests are `model-change.test.ts` and
`test/runner-model-change/native.{fixture,test}.ts`. The contributor contract
documents the explicit exception to route stickiness.

Two relevant legacy test fixtures were repaired, without removing assertions:
`retained-repair.test.ts` now installs the integration-review extension, and
`runtime-start-routes.test.ts` names the columns in its historical plan insert.
They previously failed before exercising their assertions.

## Verification receipts

Environment: existing installed dependencies, pinned OpenCode SDK/client/plugin
2.4.2, Bun `1.4.4-canary.1 (da867c60b)`, configured Git signing. No package or
lockfile changed. The native test starts an isolated embedded host with temporary
HOME/XDG directories and a scripted provider; no listener or live service is used.
Its embedded HTTP bridge is the same pinned SDK-internal test seam used by the
existing Automata fixture. Production `switchModel` is public API.

`bun run verify`: final exit 0, typecheck passed for 1,809 files. Earlier runs
failed on a new `SELECT *` (replaced with a point `SELECT id ... LIMIT 1`) and
two incorrectly shaped native probe prompt inputs (corrected to pinned `text`).
Existing repository lint warnings remain; new unused imports were removed.

`bun test --timeout 120000 src/runner/model-change.test.ts src/runner/integration-review/runtime.test.ts`:
38 passed, 0 failed, 29.79 s at the first implementation checkpoint.

`bun test --timeout 120000 src/runner/model-change.test.ts test/runner-model-change/native.test.ts`:
20 passed, 0 failed, 6.50 s after retained-repair and restart recovery coverage.
This does not replace the broader failed command below.

`bun test --timeout 120000 test/runner-model-change/native.test.ts`:
initial probe iterations failed on asynchronous plugin readiness, an invalid
variant configuration shape, and a call-count assertion that counted native title
generation. Diagnostics exposed the actual no-route failure; the fixture now
requires successful generation and uses the pinned variant array shape.
A subsequent run timed out at 120 s after all assertions and scope close had
completed; a diagnostic run terminated at its 30 s child deadline with exit 143.
The pinned embedded host retains process handles after scope close. The fixture
now exits explicitly **after** assertions and scope cleanup, as the existing
native fixture does. The standalone run then passed in 1.70 s. The final broader
run also passed its expanded native test, including busy rejection and native
commit-before-failed-ack readback.

Exact broader command, unchanged across its three runs:

```sh
bun test --timeout 120000 src/runner/model-change.test.ts src/runner/runtime-start-routes.test.ts src/runner/retained-repair.test.ts src/runner/retained-repair-recovery/failed-check-resume.test.ts src/runner/failed-resume.test.ts src/runner/integration-review/runtime.test.ts src/runner/native.test.ts src/runner/interrupted-continuation.test.ts src/runner/attempt-settlement-observation.test.ts src/runner/plan-commands.test.ts src/runner/lifecycle-machines.test.ts src/runner/lifecycle-dead-ends.test.ts test/runner-model-change/native.test.ts
```

| Run    | Result                             | Conditions                                                                                                           |
| ------ | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| First  | 197 pass, 24 fail, exit 1, 80.08 s | Old fixtures lacked review schema / used an obsolete positional insert; two legacy lifecycle failures also appeared. |
| Second | 219 pass, 3 fail, exit 1, 101.77 s | Fixture setup repaired; one additional test now reaches the same cancellation-classification defect.                 |
| Final  | 220 pass, 3 fail, exit 1, 100.97 s | Includes same-attempt retained-repair route recovery, restart reconciliation, and expanded pinned-host checks.       |

Remaining failures, not filtered, skipped or weakened:

- `retained-repair.test.ts:709`, “authorized interrupted-repair recovery uses the
  original mapped route and provenance”: expects `blocked`, observes `cancelled`.
- `retained-repair-recovery/failed-check-resume.test.ts:222`, “a fenced unprompted
  repair resumes after a settled owner cancellation”: the fixture expects the old
  authorization-fence hold but observes the unmerged-worktree preservation reason.
- The same file at line 246, “a repair stranded by an earlier generic resume
  continues”: expects `blocked`, observes `cancelled`.

Baseline isolation used a second native checkout at
`/Users/tjw/Documents/ChatGPT/opencode-lazers.worktrees/auditor-route-baseline`,
unchanged at `4e217901d5527e811a41362f8cd4307c8bb5773f`:

```sh
bun test --timeout 120000 src/runner/retained-repair-recovery/failed-check-resume.test.ts
```

Result: 20 pass, the same two failures, exit 1, 33.23 s. The third failure was
exposed by installing the missing review schema in its fixture; the unmodified
baseline fixture cannot reach that assertion. No lifecycle behavior was changed
in the standalone recovery candidate. These expectations are valid: the follow-up
below confirms the product defect and the existing 305 owner's repair. There is
no all-green **standalone** receipt.

`git diff --check 4e217901d5527e811a41362f8cd4307c8bb5773f HEAD`: passed.
`git verify-commit HEAD`: passed for implementation commit `11a2fbb2`.

## Advisory audits

Full baseline: `413ae55c-b119-404e-9872-7c57e4db7472`.
Full follow-up: `7c53c59c-8845-4327-ad80-e0f095c1e185`.
Both completed, all five analyses available. Dead-code totals and duplication
groups are unchanged; the follow-up adds three moderately complex functions,
with average maintainability unchanged at 89.3.

`lz-fallow-audit`: initially one introduced error for the dynamically launched
probe filename; following the existing `*.fixture.ts` entrypoint convention fixed
it. The last audit returned **0 introduced errors, 4 warnings**. Three are static
CRAP estimates for explicit fail-closed admission/binding guards exercised by the
runtime tests; they are retained rather than obscuring the guards or adding
suppressions. The fourth, the added fallback in the already complex retained
repair binding, was moved into its owning model resolver afterwards. Inherited
findings were left outside this recovery's scope. No suppression was added.

## Retained resources and limits

The implementation worktree remains for Architect review. The baseline worktree
remains as reproducibility evidence. A convenience-tool creation initially
returned `/Users/tjw/.local/share/opencode/worktree/b5da4c/auditor-route-recovery`;
it was never used or edited. Correctly located worktrees were subsequently
created with public native `worktree.create`, explicit canonical `from`, pinned
base and `.worktrees` parent. No worktree was forcibly removed.

No affected worker or review was resumed live: that requires integrating/loading
this control and Architect's current ownership and quiescence observations.
The three standalone red tests and host observation race limitation remain disclosed.

## Follow-up: the three reds are a pending 305 prerequisite

The original recovery checkout remains on its original source base. No Root
file, managed 305 review, worker, route, cancellation intent or workspace was
altered. No 305 implementation was copied into the delivered recovery source.

### Source proof

All three tests deliberately strand an **unprompted retained-repair reservation**:

- `retained-repair.test.ts:695–709` intercepts the repair lookup, runs two ticks,
  and requires a blocked plan with the same cancelled reservation.
- `retained-repair-recovery/fixture.ts:78–102`, called by
  `failed-check-resume.test.ts:222`, also requires the original fence-failure
  reason, attempt identity and accounting to survive.
- `failed-check-resume.test.ts:234–247` reproduces the older generic-resume
  reservation and likewise requires a blocked plan with a cancelled reservation.

The source violates those valid expectations:

1. `worker-preparation.ts:151–153` holds for the missing repair fence.
2. `cancellation.ts:450–461` releases the reservation through existing attempt
   and node cancellation transitions. It records **no** task/plan cancel request.
3. `plan-step.ts:361–374` supplies raw nodes to `planWorkDecision`.
   `plan-machine.ts:41–45,74` treats all raw cancelled nodes as dropped work.
   `cancelSettledPlan` then invokes whole-plan cancellation as `"runtime"`.
   Cleanup can consequently replace the useful hold with an unmerged-worktree
   preservation reason.
4. The raw-node assumption at `plan-step.ts:194–201` can also drop dependency
   edges. That is the second manifestation of the same cause.

Existing owner 305 already supplies the repair:

- `3dc535e4cebb0deba1418a9b3392a45a4ba8a96c`: shared
  `task-cancel.ts:planWorkNodes` classification at plan-step, finish and outcome
  boundaries preserves runtime-released reservations as unfinished work.
- `482934cc6c1cedacddb1401ed418e8857db1d143`: cancellation-epoch classification
  and its use for dependency edges, shared sources and adoption preserve both
  recovery and intentional task/plan cancellation.
- `89d0fd5feee67186b138b643512fbb7a1bc68b48` independently includes the same
  review-schema fixture installation in `retained-repair.test.ts`. Compose that
  overlapping hunk once.
- Final 305 commit `69ddafb91eea8ca66d55171eff51c7c858e0f0d5` retains unlanded
  **review** fixes through cleanup. It is not the worker-reservation cause
  correction and was not needed to prove these three failures.

### Isolated causal proof

Native creation returned
`/Users/tjw/Documents/ChatGPT/opencode-lazers.worktrees/auditor-route-305-causality`,
starting at recovery handoff `136f73c2f`, not moving Root/main.
Only the exact patches from 305 commits `3dc535e4c` and `482934cc6` were initially
applied. Both `git apply --check` calls passed. No merge or commit was made there.

The **exact original 13-file broad command above**, with every selected test
source unchanged and no filter or skipped assertion, passed:
**223 pass, 0 fail**, exit 0, 2,869 assertions, **105.91 s**.

That diagnostic composition proves all three reds are corrected by the existing
owner's product fixes. It does not replace the standalone `220 pass / 3 fail`
receipt, accept 305, or authorize a Root merge.

### Route-guard compatibility with the shared classification

After 305 keeps the plan blocked, the released attempt and node correctly remain
raw `cancelled` history. This candidate's `plan-model-change.ts:174–177` still
rejects both raw cancelled values. Existing terminal preparation admits that exact
runtime-released repair, but the new guard then refuses it.

A temporary production-wired diagnostic demonstrated:

```text
plan.state                       blocked
attempt.state                    cancelled
planWorkNodes(...)[task].state    blocked
TASK_CANCEL_REQUESTED present    false
change-model                     refused; no native switch sent
```

```sh
bun test --timeout 120000 test/runner-model-change/released-reservation.diagnostic.test.ts
```

Under 305 F1/F2 alone, the diagnostic asserting that refusal passed:
1 pass, 16 assertions, 1.074 s. That proves a compatibility gap, not successful
route recovery.

The smallest follow-up replaces the raw checks with **305's existing shared
`planWorkNodes` classification**, preserving every other ownership, quiescence,
revision, policy and native-input guard. It changes no stored lifecycle state.
The exact bounded patch is
[`route-recovery-305-compatibility.patch`](route-recovery-305-compatibility.patch).
It is **not applied to standalone source**: its shared API belongs to pending 305.
There is no optional-API shim or duplicate cancellation classifier.

The patch was tested only in the diagnostic composition. Its temporary test then
required a real authorized same-attempt route change, unchanged historical
cancellation/policy records, ordinary same-attempt resume, and correct later
explicit-cancellation classification.

Receipts with **305 F1/F2 plus that proposed guard follow-up**:

```sh
bun run verify
```

Exit 0; 1,811 files typechecked. Existing lint warnings remain.

```sh
bun test --timeout 120000 test/runner-model-change/released-reservation.diagnostic.test.ts src/runner/plan-work-release.test.ts src/runner/model-change.test.ts
```

22 pass, 0 fail, 267 assertions, 6.95 s.
`bun fmt test/runner-model-change/released-reservation.diagnostic.test.ts` and
`bun lint --fix test/runner-model-change/released-reservation.diagnostic.test.ts`
also passed before the initial diagnostic.

The **exact original broad command**, still excluding the temporary diagnostic
and with its selected test sources unchanged, was rerun after the guard change:
**223 pass, 0 fail**, exit 0, 2,869 assertions, **98.53 s**.

### Architect's compatible composition path

The standalone reds are a concrete prerequisite conflict, not stale assertions
or permission to weaken cancellation guards. Compose the existing 305 F1/F2
sequence with the recovery candidate in Architect's staged candidate; include the
bounded guard follow-up using that shared export. Resolve the duplicate fixture
installation once. Keep 305's final review-retention change under its existing
owner's review. The diagnostic checkout retains the exact source combination and
temporary regression; it is not a new task or replacement review.

Once reviewed, integrated and loaded, use the explicit route controls above and
the existing retained-worker / same-review resume controls. Preserve the credit
pause, review IDs, attempts, workspaces and historical policies. No live switch,
resume, new dispatch or native form dismissal occurred during this investigation.
