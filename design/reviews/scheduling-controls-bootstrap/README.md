# Scheduling controls bootstrap: original-scope narrowing

This was a direct Auditor review-and-fix, not a runtime-assigned task, and it changes no runtime state.

- Agent: registered Auditor, `anthropic/claude-opus-5-5` (revision 4, no variant), session `ses_dda97072effepSU1yOoMXzsY7L`.
- Tree: `opencode-lazers.worktrees/scheduling-controls-bootstrap`, base `25e16f9cf563a6f2a1d10639fadc52e94beda7b7`.
- Code commits: `56da305ab` (`feat(runner): narrow an active isolated task's effective edit scope`), then `6169a76c2` (`fix(runner): key scope instructions per command and hold narrowing on live writers`). A third fix, `3b0032d19`, follows (`fix(runner): re-base a narrowing's pending hold on the reservation before each addition`). The final tested code commit is `3b0032d19`.
- Scope correction applied: control A (narrowing) only. No task-edge drop control was started. There are no `dropTaskDependencies` or schedule graph edits, and the existing cancellation edge logic in `plan-step.ts` is unchanged.

## Findings (confirmed at base)

| Source                                                                                                           | Effect                                                                                     |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `commands-scope.ts` refused removal of original scope, and refused any removal while the task has active writers | No control could narrow an active task                                                     |
| `store.effectiveWriteScope` unioned the original scope back into every amendment                                 | Amendments could only grow the scope                                                       |
| `effectiveReservationScope` reserves edit plus create; `tasks/schedule/refresh.ts` mirrors it                    | The broad original scope blocks disjoint candidates in both the runtime and the Tasks list |

Failing-before evidence: all 6 new tests failed against the base sources (src stashed). `CommandInput` rejected `scopeReplacement` with `unrecognized_keys`, and the projection kept the reservation held. The existing control still refuses with `Scope amendment cannot remove original task scope` (asserted).

## The control

```jsonc
// lz-plan-command
{
  "requestID": "narrow-296",
  "planID": "<plan>",
  "action": "amend-scope",
  "taskID": "<task>",
  "scopeReplacement": ["src/runner/**", "src/planning/tasking.ts", "src/comparisons/**"],
  "reason": "Checkpoint: remaining obligations stay in these paths.",
}
// → { status: "scope-narrowed", writeScope, removals, instructionUpdates, version }
```

Rules (`src/runner/scope-narrowing/`):

- **Narrow only.** Each pattern is an exact file (covered if a current edit pattern matches it) or a literal `dir/**` subtree (covered by an equal pattern, an enclosing literal `X/**`, or `**`). Any other glob is refused as ambiguous; glob subsets are never proved. Widening is refused with a pointer to `scopeAdditions`.
- **Where it applies.**
  - Allowed: an unstarted task, which narrows at once.
  - Allowed: the task's active isolated attempts.
  - Refused: the shared checkout, stopped work, and a pending adoption (also refused by the existing plan-level adoption guard).
- **Current work must stay covered.** For each active attempt, the committed diff from its base plus staged, unstaged and untracked paths must classify as `in-scope` or `expected-new` under the narrowed strict model. Otherwise the command is refused with up to 20 paths and statuses, and nothing is touched.
- **Recorded state.** `SCOPE_AMENDED` gains these fields; no schema migration:
  - `baseline`: replacement patterns counted as authored. They are not amended, so naming a protected path releases nothing; patterns that were already amended stay amended.
  - `narrowing: { reservation, effectIDs }`. `reservation` is the effective reservation just before the mutation; `effectIDs` is historical evidence only.
  - Later additive amendments carry `baseline` forward and re-base `narrowing.reservation` on the effective reservation before them, so original scope never comes back.
- **Strict classification.** A narrowed `ScopeModel` has `strict: true`, so only edit and create authorize a change. There are no implied allowed-new or companion files, so classification matches the narrowed reservation. Out-of-scope edits hold at verification.
- **Reservation release waits for delivery to live writers.**
  - `heldReservation` adds `narrowing.reservation` while `narrowingDelivered` is false. That is, while any live attempt (`preparing`, `running`, `verifying`) has a newest `scope-instruction` effect that is not `completed` with `nativeEntryConfirmed`.
  - Intended, uncertain, skipped or failed delivery keeps the reservation held. Ended attempts owe nothing.
  - Delivery uses one keyed native entry per attempt, upserted, through the existing effect, reconciliation and restart path.
  - Narrowing (`scope-narrowed`) and renewal (`scope-instruction-renewed`) wake the scheduler.
- **The Tasks list agrees.** `refresh.ts` uses the same functions (`amendedEditScope`, `heldReservation`, `narrowingDelivered`). The schedule trigger also queues `reservations` on `EFFECT_COMPLETED` of kind `scope-instruction`, and attempt state changes already queue them; triggers reconcile on load.
- **Task reread.** `taskInstructions` shows the narrowed write scope, replacing the original, with strict wording.
- **Compatibility.** `scopeAdditions` and `scopeRemovals` are unchanged. Removals still cannot drop the original scope, or the baseline after a narrowing.

## Scenarios and checks

| Check                                                                                                   | Result                   |
| ------------------------------------------------------------------------------------------------------- | ------------------------ |
| `bun install --frozen-lockfile`                                                                         | exit 0                   |
| `bun run verify`                                                                                        | exit 0                   |
| New tests: `src/runner/scope-narrowing/` (model and runtime) and `src/tasks/schedule/narrowing.test.ts` | 8 pass, 0 fail           |
| Affected suites (below)                                                                                 | 197 pass, 0 fail (105 s) |
| `runtime.test.ts` and `runtime-profile.test.ts` with `-t scope`                                         | 2 pass                   |
| `schema`, `tools`, `architect`, `legacy-fields`, `roles`, `instructions`, `detail*` tests               | 39 pass                  |
| `bun run build:server`                                                                                  | exit 0                   |
| `git diff --check`                                                                                      | clean                    |

The affected suites run: `src/runner/scope-narrowing/`, `runtime-scope`, `runtime-dependencies`, `adopted-descendant`, `scheduling-selection`, `scope`, `scope-git`, `plan-commands`, `hold-actions`, `recovery-bundle`, `src/tasks/schedule/` and `instructions`.

The runtime scenario uses an active isolated task with `src/**` beside a disjoint `src/b/y.txt` candidate. It covers:

- The narrowing is recorded, an exact replay returns the same result, and the proposal is unchanged.
- Delivery is uncertain, so the reservation still holds `src/**`, and the projection holds b behind it.
- After a restart, the instruction reaches the same session and the reservation becomes `["src/a/**"]`.
- After reconcile, b dispatches. Attempt, session and plan IDs are unchanged.
- The projection releases b.
- Widening to `src/b/**` is refused as a conflict.
- An additive `src/d/**` keeps the narrowed baseline.

A trigger ablation (the trigger change removed) makes the projection test fail. The runtime test also passes `allowScopeOverlap` so the two overlapping tasks can share one plan.

## Second pass: liveness and identity (`6169a76c2`)

Sources re-derived: `native.ts` `updateInstruction` (list, keyed `entry.put` upsert, readback) and `effect-reconciliation.ts` `reconcileScopeInstruction`. Effect state transitions come from `lifecycle-machines.ts` and every `'effect',state,'failed'` site.

1. **Operation identity.**
   - **Defect:** the database effect ID was `fingerprint(payload)`. Narrowing to B, adding A back, then narrowing to B again with the same reason produced the same payload. The second narrowing failed with `UNIQUE constraint failed: runner_effects.id` (shown failing before the fix).
   - **Fix:** the commanding `plan.version` is now part of the effect ID. An exact replay of the same `requestID` still returns the recorded result.
   - **Native entry key:** a reused key is never a native collision; the native call is an upsert with readback. The real native defect was stale entries: the old per-scope key (`lazers-scope-<attempt>-<scope fingerprint>`) left a wider additive entry beside a later narrowing. The key is now `lazers-scope-<attempt>`, so each instruction upserts the whole scope in force.
   - **Ordering:** an older pending instruction for the same attempt now settles as `skipped`/`supersededBy` instead of writing its text over a newer one.
   - **Fixture:** the test host's first-effect-by-key lookup was a fixture artifact. It now matches key and text (`runtime.fixture.ts`).
   - **Legacy sessions:** old-key entries from earlier additive amendments stay in the session. The narrowed text says it replaces every earlier LAZERS scope instruction for the attempt.
2. **Delivery hold for live writers.** `narrowingDelivered` (`scope-narrowing/model.ts`) is the one SQL rule shared by the store and the Tasks projection. The previous reservation stays held while any live attempt (`preparing`, `running`, `verifying`) of the task has a newest scope instruction that is not `completed` with `nativeEntryConfirmed`. Reachable states:
   - **Errors and lost replies** become `uncertain`. The existing reconcile path delivers them through the same keyed upsert and readback; this is tested without a restart, and the restart path was already tested.
   - **Skipped** (the attempt was not executing, or the plan was cancelling) is not delivery. The same attempt can execute again: resume moves it to `preparing` at `commands-recovery.ts:199`, and the retained-repair recovery at `commands-retained.ts:466` does the same. Sending the same `scopeReplacement` again then returns `scope-instruction-renewed`: fresh intents for those attempts only, with `SCOPE_INSTRUCTION_RENEWED` recorded. History is never rewritten. In the test, the stop and the resume are SQL state updates standing in for those production transitions; the skip itself is the production reconcile.
   - **`failed`** is not produced for `scope-instruction` by any source path. The renewal rule covers it anyway.
   - **An ended attempt or a fresh retry** no longer strands the hold: a new attempt has no owed instruction and reads the narrowed task instructions. A stale uncertain effect on a dead attempt is ignored.
   - With nothing owed, the same replacement still returns `scope-unchanged`.
   - **Tasks list:** it releases on `EFFECT_COMPLETED`, and on attempt state changes through the existing reservation trigger.
3. **Physical shared checkout.**
   - **Guard:** an active attempt cannot narrow if the plan body's `workspaceMode` is `shared`, or if `samePhysicalWorkspace(attempt.workspace, projectDirectory)`. That check resolves aliases and symlinks, and an unreadable location counts as shared.
   - **Regression:** an attempt recorded at a symlink alias of the project root. Before the fix it was refused only by chance, for the root's untracked files.
   - **Per-plan homes seam:** the shared check in `proveNarrowing` (`scope-narrowing/command.ts`) should compare against the plan's resolved home instead of `store.repository.projectDirectory` once homes exist. Recorded paths are not relocated.

Second-pass checks:

| Check                                                                                                                                                                                                               | Result                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Five new cases against the previous code                                                                                                                                                                            | all 5 fail, including the `UNIQUE constraint` round trip                         |
| `bun run verify`                                                                                                                                                                                                    | exit 0 (the unbounded-read guard required `LIMIT 100` on the live-attempt query) |
| `scope-narrowing`, `runtime-scope`, `native`, `src/tasks/schedule/`, `schema`, `plan-commands`, `tools`, `scope`, `instructions`, `recovery-bundle`, `hold-actions`, `runtime-dependencies`, `scheduling-selection` | 248 pass, 0 fail                                                                 |
| After the `LIMIT` change: `scope-narrowing`, schedule narrowing, `runtime-scope`, `adopted-descendant`                                                                                                              | 57 pass                                                                          |
| `runtime.test.ts` and `runtime-profile.test.ts` with `-t "scope\|instruction"`                                                                                                                                      | one transient failure on the first run, then 9 clean reruns (below)              |
| `bun run build:server`                                                                                                                                                                                              | exit 0                                                                           |
| `git diff --check`                                                                                                                                                                                                  | clean                                                                            |

The failure was in `runtime-profile.test.ts` "an Architect scope amendment during verification does not stop the prepared candidate". It is an observed transient of uncertain attribution: 1 failure, then 9 passing reruns (4 filtered, 5 targeted). The failure output was not captured, and no baseline run was made. The test exercises additive scope instructions, which this change touches, so it is not established as pre-existing. The test is timing-gated (a sleep loop and real checks); this stays an open risk.

No edge-control fields, `plan-step.ts` changes or schedule graph mutation were added.

## Third pass: re-based pending hold (`3b0032d19`)

**Defect (found in the parent's review of `6169a76c2`).** An additive amendment carried `amendment.narrowing` unchanged. Sequence:

1. A narrowing to B was confirmed and released the original C.
2. A later `scopeAdditions` A left its instruction pending or uncertain.
3. That pending newest instruction resurrected C in the reservation, so a candidate freed by B was held again.

**Fix.** An additive amendment re-bases `narrowing.reservation` on `store.effectiveReservationScope(task)` read before the mutation:

- After a confirmed narrowing, that reservation is just the narrowed one.
- While the narrowing itself is undelivered, it still holds the original.

A narrowing already recorded the reservation before its own mutation, so narrow → add → narrow follows the same rule (the round-trip test ends at `["src/a/**"]`).

**Regression tests:**

- After a confirmed narrowing, with b running, a disjoint addition `src/d/**` with a lost reply holds exactly `["src/a/**", "src/d/**"]`. The Tasks projection's stored reservation fingerprint matches.
- An addition while the narrowing itself is undelivered keeps `src/**` held, with projection parity.

The first case fails on `6169a76c2` (`"src/**"` is present); the second passes there and after the fix.

| Check                                                  | Result  |
| ------------------------------------------------------ | ------- |
| `scope-narrowing`, schedule narrowing, `runtime-scope` | 34 pass |
| `src/tasks/schedule/`                                  | 70 pass |
| `bun run verify`                                       | exit 0  |
| `bun run build:server`                                 | exit 0  |
| `git diff --check`                                     | clean   |

## Fourth pass: renewal wake-up and composition

- **Defect:** `commandWakesScheduler` did not include `scope-instruction-renewed`.
- **Fix:** `d4bd8ddc5` adds it. The renewal test now counts one scheduler wake per renewal; on `e58d3c087` it failed (expected 3, received 2).
- **Report:** `6ff816c6f` aligns the rules above with the live-writer hold (`narrowingDelivered`).
- **Merge:** `2f277d4dd` merges main `642384d7c` (no rebase). Main changes only `src/architect.md` and one review note.

Checks on the merge:

| Check                                                                                                  | Result           |
| ------------------------------------------------------------------------------------------------------ | ---------------- |
| `scope-narrowing`, `runtime-scope`, `src/tasks/schedule/`, `instructions`, `schema`, `architect` tests | 126 pass, 0 fail |
| `bun run verify`                                                                                       | exit 0           |
| `bun run build:server`                                                                                 | exit 0           |
| `git diff --check 25e16f9cf HEAD`                                                                      | clean            |

Before the merge, after `d4bd8ddc5`: `scope-narrowing`, schedule narrowing and `runtime-scope` gave 34 pass, and verify, server build and diff check were clean.

## Remaining concerns

- The `runtime-profile.test.ts` failure (1 in 10 runs, see the second-pass checks) has uncertain attribution and no baseline comparison.

- Native sessions keep scope entries written under the old per-scope keys. The narrowed text supersedes them in words, but no entry is removed.
- The renewal test reaches skipped-then-live with SQL state updates standing in for stop and resume. The production resume preconditions were not exercised end to end.
- The current diff does not predict future edits. Strict narrowed verification and divergence holds, explicit re-widening and conflict checks remain the guard.
- `lz-fallow-audit` is bound to the session's canonical workspace and refused this tree (`path-outside-workspace`), so no analyzer run was recorded. No analyzer gate was required.
- Live activation, the actual scopes for 296, 290, 292 and 302, and integration belong to the parent Architect.

## Regular Desktop activation

Observed by the external driver on 2026-11-29 at 04:26 UTC, after Architect
integrated and pushed `f2696a1c1` and rebuilt the canonical server bundle:

- The registered `lz-plan-command` exposed `scopeReplacement`. Architect used
  the existing `amend-scope` action on the original LZ-296 task.
- Scope-instruction effect `d047fe5ad2e02a94a6b4cb04c291ec89759346892b16c1853b85d9f6d0173969`
  reached `completed`, with `nativeEntryConfirmed: true` for the same worker.
  This confirms native entry readback, not model consumption.
- LZ-296 retained attempt `bd3eec2b-639f-4d54-9547-70d53fefbfad`, session
  `ses_e6bf30d3e64c4b38a8c86cb4d1c45dd7` and its recorded worktree.
- LZ-292 started attempt `531099e0-e501-4fad-a6ba-0461cd095555`; LZ-302 started
  attempt `daa6a46e-76cc-4174-94d2-5dab99c1dd0b`. Both have separate native
  worktrees and active native sessions. The read-only attempt query found all
  three attempts in `running`.
- The regular Desktop Tasks panel showed all three rows with the Running icon
  and observed active foreground activity. Radar showed `3 running`, all three
  worker nodes plus Architect, and 85 flows over two minutes.

No separate Desktop instance, manual workflow SQL update, worker replacement
or rebase was used for this observation. Other queued tasks still show their
current source reservations or producer dependencies; this observation does not
claim the remaining release work is complete.
