# Scheduling controls bootstrap: original-scope narrowing

This was a direct Auditor review-and-fix, not a runtime-assigned task, and it changes no runtime state.

- Agent: registered Auditor, `anthropic/claude-opus-5-5` (revision 4, no variant), session `ses_dda97072effepSU1yOoMXzsY7L`.
- Tree: `opencode-lazers.worktrees/scheduling-controls-bootstrap`, base `25e16f9cf563a6f2a1d10639fadc52e94beda7b7`.
- Tested code commit: `56da305ab8dcd841720510092da48f8a71d14f43` (`feat(runner): narrow an active isolated task's effective edit scope`).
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
  - `narrowing: { reservation, effectIDs }`.
  - Later additive amendments carry both forward, so original scope never comes back.
- **Strict classification.** A narrowed `ScopeModel` has `strict: true`, so only edit and create authorize a change. There are no implied allowed-new or companion files, so classification matches the narrowed reservation. Out-of-scope edits hold at verification.
- **Reservation release waits for delivery.**
  - `heldReservation` keeps the previous reservation (taken before the command) until every narrowing `scope-instruction` effect reaches `completed`.
  - Intended, uncertain or failed delivery keeps it held.
  - Delivery uses the existing keyed effect, reconciliation and restart path to the exact attempt session.
  - The command wakes the scheduler.
- **The Tasks list agrees.** `refresh.ts` uses the same pure functions (`amendedEditScope`, `heldReservation`, `effectsCompleted`). The schedule trigger now also queues `reservations` on `EFFECT_COMPLETED` of kind `scope-instruction`; triggers reconcile on load.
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

## Remaining concerns

- If delivery ends `failed`, the old reservation stays held until the attempt ends. This is safe, but there is no re-delivery control.
- Narrowing back to a previously used exact write scope reuses the instruction key, which would collide with the earlier effect ID. The additive path has the same limitation.
- The current diff does not predict future edits. Strict narrowed verification and divergence holds, explicit re-widening and conflict checks remain the guard.
- `lz-fallow-audit` is bound to the session's canonical workspace and refused this tree (`path-outside-workspace`), so no analyzer run was recorded. No analyzer gate was required.
- Live activation, the actual scopes for 296, 290, 292 and 302, and integration belong to the parent Architect.
