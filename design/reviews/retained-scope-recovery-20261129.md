# Retained-scope recovery review (2026-11-29)

Reviewer: registered Auditor, direct Architect review. Checkout:
`opencode-lazers.worktrees/retained-scope-recovery-review`, reviewed candidate
`f5a7d6db4 fix(runner): queue retained repairs behind active reservations`
(on `a99645607`, the reviewed LZ-304 upgrades). No live command, service reload,
database change or new worker was issued from this lane.

## Cause under review

Before `f5a7d6db4`, `retained-repair` called `Dispatch.preparationAllowed()` at
three admission points (preparation, final revalidation, atomic command). An
overlap with another active writer's reservation rejected the request outright,
so LZ-306 could not queue behind LZ-293 on the shared `src/streams/sources/index.ts`
reservation, and amend-scope could not run on the accepted plan. Root's commit
removes only those three checks. The admitted attempt moves to `preparing`
through the existing lifecycle transition and waits in
`Dispatch.promptAdmissionAllowed()`.

## What was checked

| Area                           | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Queue vs prompt boundary       | `prepareWorker` calls `promptAdmissionAllowed` before the session, before the prompt and right before the prompt effect. A queued repair is `preparing` with a new `message_id`, so `hasPromptForAttempt` treats it as unsent. Unsent conflicting attempts yield to the older `started_at`, so two queued repairs cannot deadlock each other.                                                                                                                                                                                                     |
| Scope/adoption/capacity        | `promptAdmissionAllowed` → `preparationAllowed` (attempts + adoptions) and the capacity queue. `adoption-reservations` refuses an adoption that overlaps any `preparing/running/verifying` attempt, including a queued repair. `assertAmendmentReservations` also counts the queued repair.                                                                                                                                                                                                                                                       |
| Retained identity              | Owner, assignment, session, workspace, artifact, route, source-landed, uncertain-effect, dependent and same-physical-workspace checks remain in all three admission paths.                                                                                                                                                                                                                                                                                                                                                                        |
| Restart/idempotence            | Root's regression covers restart and replay. Not re-derived.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Scope instruction while queued | `intendScopeInstructions` targets a `preparing` attempt that has a non-failed prompt effect. The retained attempt keeps its original completed prompt effect, so a narrowing reaches the same session (`lazers-scope-<attempt>`). `reconcileScopeInstruction` delivers to `preparing` attempts. `heldReservation` keeps the old reservation until `nativeEntryConfirmed`. New regression below shows the order: instruction delivered, then the repair prompts while the other writer stays running. Uncovered committed paths are still refused. |
| LZ-304 composition             | Upgrade/installation suites pass on the composed tree (see checks).                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

## Finding (fixed): prompt-time reservation loss held the plan

Removing the admission check makes a new interleaving possible. A younger
retained repair A passes `promptAdmissionAllowed`. It then awaits native reads in
`retainedRepairPromptCurrent` (`waitForSession`, owner and worker sessions).
Meanwhile an older overlapping retained repair B is admitted, which the old
admission check used to refuse. The method's final `preparationAllowed` returns
false. `prepareWorker` treated every false result as an ownership change and
held A's plan with "Retained worker ownership or input changed before repair
prompt admission". B ran to acceptance and A stayed blocked until a manual
`reconcile`.

Real fixture reproduction (red on `f5a7d6db4`): the received plan state was
`blocked` with that reason. The final check must stay synchronous right before
the prompt effect, because it stops two conflicting writers from both
prompting. Only the response changes:

```ts
// retained-repair-records.ts
async retainedRepairPromptCurrent(...): Promise<"current" | "changed" | "reserved"> {
  if (!(await this.retainedRepairWorkerCurrent(plan, attempt, repair))) return "changed"
  return this.preparationAllowed(attempt) ? "current" : "reserved"
}
// worker-preparation.ts
if (repairState === "reserved") return   // waits; a later tick re-admits
if (repairState === "changed") { hold(...); return }
```

The change adds no state, no ledger and no gate, and no prompt guard is
weakened. Queue admission still accepts the request.

## Tests added (`src/runner/runtime-retained-repair.test.ts`)

- `a retained repair that loses its reservation during prompt revalidation waits instead of holding`:
  the older repair is admitted from inside the younger repair's `waitForSession`.
  The younger plan stays `running`/`preparing` with no prompt. After the older
  one finishes, the younger completes on the same attempt, session and workspace.
  Red before the fix, green after.
- `narrowing a queued retained repair's unused overlap delivers its instruction, then prompts beside the writer`:
  this is the live LZ-306 path. Narrowing that drops a committed path is refused,
  and dropping the unused overlap returns `scope-narrowed` with one instruction.
  The scope entry reaches the same session and the repair prompts while the
  blocker stays `running`. This passes on both trees and is coverage only.
- The existing direct call to `retainedRepairPromptCurrent` now expects `"current"`.

## Checks (actual)

- `bun run verify`: formatted, no type errors. Lint warnings exist only in other
  files; `bun lint` on the 3 changed files reports no problems.
- `git diff --check`: clean.
- `bun test --timeout 120000 src/runner/runtime-retained-repair.test.ts src/runner/scope-narrowing/ test/delegated-capacity/ src/storage/installation/ test/upgrade/ src/runner/runtime-scope.test.ts src/runner/scheduling-selection.test.ts src/runner/retained-reverify.test.ts src/runner/lifecycle-machines.test.ts src/runner/lifecycle-dead-ends.test.ts src/runner/failed-resume.test.ts src/runner/interrupted-continuation.test.ts src/runner/adopted-descendant.test.ts`:
  193 pass, 2 fail. Neither failure comes from this change:
  - `lifecycle-machines.test.ts` "no accidental sink states": the `discussion`
    domain (`e1670306e`, already on `3db999a81`) has no goal entry. It fails
    identically with this change stashed.
  - `test/upgrade/pre-release-review.test.ts`: it fails only when run after
    `retained-reverify.test.ts`, whose `spyOn(crypto, "randomUUID")` leaves the
    property non-configurable. It passes alone, and the required set passes
    alone: `test/delegated-capacity/ src/storage/installation/ test/upgrade/`
    gave 15 pass, 0 fail.
- `runtime-retained-repair.test.ts`: all 37 pass, including both new tests.
- `bun run build:server`: succeeded.

## Audits (advisory)

- `lz-fallow-report` baseline `f0b40642-220c-43b0-81f6-4dab3b7f7a0d`: the tool
  call was interrupted, so the run has no analyses.
- `lz-fallow-report` after (inspection) `dbcb94fa-2f34-4cd7-a036-def770a76ba7`:
  completed.
- `lz-fallow-audit` on the changed files gave 2 warnings, both kept knowingly:
  - `prepareWorker` complexity went from 46 to 47 cyclomatic. The function was
    already far over the limit, and splitting it is outside this review.
  - `retainedRepairWorkerCurrent` has an estimated CRAP of 64. It is the old
    method body moved under a new name; complexity did not change.

## Final commit

`9224f00cf fix(runner): wait when a retained repair loses scope at prompt time`
on `f5a7d6db4`. Signed, configured identity, no AI trailer.

## Remaining concerns

- Retained-repair recovery (`retained-repair-preparation.ts` at 376/447/652),
  plain `resume` (`commands-recovery.ts:421`) and startup settlement still reject
  on a conflicting reservation at admission, which retained-repair no longer
  does. No live dead end was demonstrated for those paths, so they were left
  unchanged.
- While a repair is queued it counts as an active reservation. An overlapping
  writer's additive `amend-scope` is refused until the repair finishes or is
  narrowed. This matches existing `preparing` semantics.
- The `lifecycle-machines` sink-state test and the `crypto.randomUUID` test-order
  pollution predate this review and need separate owners.

## Final focused check on the composed candidate

Composition: `63a841bae chore(review): compose release qualification notes with
retained repair fix` on `384e4cf43`. Since `384e4cf43` the composed tree changes
only `.agents/plans/handoff-2026-11-29.md` and
`design/reviews/0.3.0-upgrade-preservation.md`; source is unchanged.

Commands were run separately, each exit status taken directly from the shell:

| Command                                                                | Exit | Result                              |
| ---------------------------------------------------------------------- | ---- | ----------------------------------- |
| `bun test --timeout 120000 src/runner/runtime-retained-repair.test.ts` | 0    | 37 pass, 0 fail, 780 expect() calls |
| `bun run build:server`                                                 | 0    | built                               |
| `git diff --check`                                                     | 0    | clean                               |

The two failures from the earlier wider run are still open; this check neither
waives nor fixes them. The 193 pass / 2 fail run did not pass.

- `src/runner/lifecycle-machines.test.ts` "no accidental sink states": the
  `discussion` domain has no goal entry. The failure predates this work.
- `test/upgrade/pre-release-review.test.ts` fails only when run after
  `src/runner/retained-reverify.test.ts`. That test's
  `spyOn(crypto, "randomUUID")` leaves the property non-configurable, so this is
  a test-isolation failure.

## Aggregate check on combined main `6d5ede745`

Tree: `6d5ede745cc0b585f1f89d74593b1177434200ce`. It contains `9224f00cf` and
`499f09755`, and Root's test-reliability fixes `16ad629f` and `7c9d5e6d`.
`16ad629f` resolves the `discussion` goal entry and makes the goal map
type-safe. `7c9d5e6d` restores the exact `crypto.randomUUID` descriptor and
makes the upgrade fixture use the plan ID the store returns.

Same aggregate command as the earlier wider run. Each exit status was taken
directly from the shell:

| Command                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Exit | Result                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ----------------------------------------------- |
| `bun test --timeout 120000 src/runner/runtime-retained-repair.test.ts src/runner/scope-narrowing/ test/delegated-capacity/ src/storage/installation/ test/upgrade/ src/runner/runtime-scope.test.ts src/runner/scheduling-selection.test.ts src/runner/retained-reverify.test.ts src/runner/lifecycle-machines.test.ts src/runner/lifecycle-dead-ends.test.ts src/runner/failed-resume.test.ts src/runner/interrupted-continuation.test.ts src/runner/adopted-descendant.test.ts` | 0    | 195 pass, 0 fail, 2835 expect() calls, 16 files |
| `bun run verify`                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 0    | formatted, no type errors                       |
| `git diff --check`                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 0    | clean                                           |

The earlier 193 pass / 2 fail result on `9224f00cf` still stands as a record of
that tree. On `6d5ede745`, both failures recorded there no longer reproduce.

## R1: failed retained repairs resume from current worker facts (2026-11-29)

Justin and an independent review replaced the earlier full-proof candidate. I kept that candidate
unmerged on branch `wip/retained-check-failure-full-proof` (signed, tip `2c81d6e1b`): its
candidate and receipt gates, event-window fingerprints, catch-all resume veto,
`check-failure-fence.ts`, v3 marker and incident replay. It is not part of the deliverable.

R1 branch: `fix/retained-failed-check-resume-r1`, cut from committed main `afb1b381c`. No rebase.

- `9f5699f89 fix(runner): resume failed retained repairs from current worker facts`
- `441a18fd8 refactor(runner): name the terminal continuation selection`

### Cause

A retained repair's native input completes, and verification or candidate capture then fails the
attempt. `prepareResumeContinuation` picked a terminal continuation only for running or verifying
attempts, or for a failed native turn. So `resume` fell through to the generic path. That path
reserved a new input the repair lineage cannot follow, and worker preparation fenced it with
"Retained repair is missing a valid owner/control authorization fence".

### Change

- `continuation-preparation.ts`: a failed attempt that the latest retained repair reuses takes the
  terminal continuation.
- `interrupted-continuation.ts`: `terminalWorkerContinuationProblem` admits a failed node and
  attempt whose worker is idle with outcome `succeeded` and a completed current input. Only for
  that case:
  - it skips the running-turn hold and stop comparisons, which cannot describe a check failure;
  - it accepts a blocked plan, or a cancelled or failed plan, which the owner's explicit `resume`
    already admits.

All other checks still apply: current owner, exact latest attempt, owned session and workspace,
assigned input, route, busy/pending input, forms and permissions, shells and children, unresolved
effects, and competing reservations.

The resume records `terminalInputID`, `terminalOutcome: "succeeded"` and the existing
`retainedRepairContinuation/v1` marker. No state, ledger or gate was added.

### Corrections to my earlier claims (appendices on the WIP branch)

- A clean moved HEAD is not a safety defect. The worker continues, ordinary verification checks
  the new candidate, and acceptance is success.
- The dirty-checkout failure I saw was most likely an artifact of the fixture, which commits only
  the task file. It is not a reason to refuse resume.
- A candidate capture failure also leaves a failed attempt that can be resumed. It is not a
  forbidden resume.
- A past cancellation stops dispatch and stays in history; a fresh owner resume authorizes the
  continuation. Two unprompted reservations are not, by themselves, a refusal.

### Tests

`src/runner/retained-repair-recovery/failed-check-resume.test.ts` uses public commands and the
real check-failure fixture. All 11 tests pass. With the source stashed, 10 of 11 fail.

| Case                                                                           | Result                               |
| ------------------------------------------------------------------------------ | ------------------------------------ |
| Normal failed check, restart, resume                                           | same worker, accepted                |
| Check fails again after resume, then resume again                              | accepted                             |
| Reconcile re-hold, then resume                                                 | accepted                             |
| Owner `cancel` (prompts nothing, `CANCEL_REQUESTED` kept), then resume         | accepted                             |
| Clean moved HEAD with useful work, then resume                                 | accepted after ordinary verification |
| Candidate capture failure, then resume                                         | accepted                             |
| Foreign caller, busy worker, pending form, changed route, changed native input | refused before any reservation       |

In `interrupted-continuation.test.ts`, I replaced the unit case "completed turn without a failed
native outcome" (rejected) with an acceptance case. That case also covers a cancelled plan and the
pending-form refusal. In `runtime-retained-repair.test.ts`, the sibling test now selects attempts
by task (a two-attempts-in-one-millisecond flake).

### Checks (exit status taken directly from the shell, on `441a18fd8`'s tree)

| Command                                                                                                                                                                                                                                                                                                                    | Exit | Result                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | --------------------------------- |
| `bun run verify`                                                                                                                                                                                                                                                                                                           | 0    | clean                             |
| `bun test --timeout 120000 src/runner/runtime-retained-repair.test.ts src/runner/interrupted-continuation.test.ts src/runner/failed-resume.test.ts src/runner/retained-repair-recovery/ src/runner/terminal-worker-continuation.test.ts src/runner/runtime-continuation.test.ts src/runner/idle-retained-terminal.test.ts` | 0    | 123 pass, 0 fail, 1824 assertions |
| 195-test aggregate (same command as earlier)                                                                                                                                                                                                                                                                               | 0    | 195 pass, 0 fail, 2837 assertions |
| `bun run build:server`                                                                                                                                                                                                                                                                                                     | 0    | built                             |
| `git diff --check`                                                                                                                                                                                                                                                                                                         | 0    | clean                             |

`bun run verify` reformats `design/reviews/retained-recovery-current-authority-20261129.md`, which
another lane owns. I restored it and did not commit that formatting.

On the current branch, `failed-check-resume.test.ts` replaces Root's `.cache/driver` probes. Those
probes import the `check-failure` modules by absolute path, and those modules exist only on the
WIP branch.

### Audits (advisory)

- Fallow follow-up `5ba042d0-6216-45e9-a681-921dad25d60b` against baseline
  `50cb6771-adf7-4089-b4bf-886577fc35b5`.
- `lz-fallow-audit` against `afb1b381c`: verdict `warn`, no introduced errors.
- One worsened warning: `terminalWorkerContinuationProblem` went from 88 to 95 cyclomatic. It was
  already far over the limit.

### Limitations

Root owns the 2.4.2 pins, tool typing, Tasks/Open worker, detector follow-up and current-owner
files. This lane did not edit them. Any typing limitation there is outside this branch and will
compose at integration. Parent's public retry of LZ-306 from `df191d563` is unaffected. I issued no
live command, service or window reload, or push.
