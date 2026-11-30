# Explicit native route recovery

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
| Second | 219 pass, 3 fail, exit 1, 101.77 s | Fixture setup repaired; one additional test now reaches its stale lifecycle expectation.                             |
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
to make these older expectations pass. Architect must resolve this red evidence;
there is no all-green combined receipt.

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
The three red legacy tests and host observation race limitation remain disclosed.
