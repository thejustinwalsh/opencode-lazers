# Retained recovery removal

Status: **implemented and verified.** Base `ea4dac450`.

| Commit                   | Content                                                                      |
| ------------------------ | ---------------------------------------------------------------------------- |
| `9f5699f89`, `441a18fd8` | Worker's simplified replacement and outcome tests, kept unchanged in history |
| `25004d2fd`              | Worker's review note                                                         |
| `d19306776`              | Merge of `fix/retained-failed-check-resume-r1`                               |
| `d30af9f74`              | This repair                                                                  |

The rejected full-proof candidate (`wip/retained-check-failure-full-proof`, tip `2c81d6e1b`) is not an
ancestor. None of its symbols, v3 marker or candidate gates are in the source. Its branch and both
worker worktrees are untouched.

## What the simplified branch still missed

Measured through public commands on the merge `d19306776`, before `d30af9f74`:

| State, then owner `resume`                           | Before                         | After                           |
| ---------------------------------------------------- | ------------------------------ | ------------------------------- |
| Repair cancelled after its turn                      | accepted, then held, cancelled | same worker, 1 prompt, accepted |
| Repair cancelled before its first prompt             | accepted, then held, cancelled | same worker, 1 prompt, accepted |
| Resumed repair cancelled before its new prompt       | accepted, then held, cancelled | same worker, 1 prompt, accepted |
| Fenced unprompted repair, settled owner cancel       | accepted, then held, cancelled | same worker, 1 prompt, accepted |
| Stranded by an earlier generic resume (LZ-306 shape) | refused ("lineage changed")    | same worker, 1 prompt, accepted |

Cause: two authorities. The command accepted a resume; `retainedRepairForAttempt` then replayed
`runner_transitions` and vetoed it at prompt time. The v1/v2 recovery already on main had the same
defect as the rejected v3, so a working continuation had to replace it.

## Removed

`src/`: +727 / −2,387 (non-test +180 / −1,907).

| File                                    | Removed                                                                                                                                                                           |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retained-repair-recovery/lineage.ts`   | Whole file: `proveUnpromptedRetainedRepairFenceFailure`, `traceRetainedRepairReservations`, `retainedRepairReservationsRemainUnprompted`, `retainedRepairPredecessorPromptProven` |
| `retained-repair-recovery/authority.ts` | `retainedRepairAuthorMatchesHistory`, `hasRecordedRetainedRepairAuthor`                                                                                                           |
| `retained-repair-preparation.ts`        | `prepareRetainedRepairRecovery`, `retainedRepairRecoveryCurrent`                                                                                                                  |
| `commands-retained.ts`                  | `commandRecoverRetainedRepair` (writer of `retained-repair-recovered` and v1/v2 markers)                                                                                          |
| `command-pipeline.ts`                   | `revalidateRetainedRepairRecovery`                                                                                                                                                |
| `interrupted-continuation.ts`           | `resolveRetainedRepairInputLineage`, `RETAINED_REPAIR_FENCE_FAILURE_REASON`, lineage types                                                                                        |
| `retained-repair-records.ts`            | `transitionHistory`, `RETAINED_REPAIR_EVENTS`, author, chain and receipt replay in `retainedRepairForAttempt`                                                                     |
| `runtime-helpers.ts`                    | `RetainedRepairRecoverySeed`, `RunnerTransitionRecord`                                                                                                                            |

Existing rows with v1/v2 receipts stay readable: the reader uses `terminalInputID` and
`terminalOutcome`, which those receipts also carry. No schema, XState or data change.

## Continuation rule

```text
resume, latest retained repair reuses this attempt, and it is
  failed | cancelled | exhausted (node equal)  or  preparing with a running node
    -> prepareTerminalContinuation          ContinuationPreparation.stoppedRepair
```

| Decides admission (current)                                                               | Does not decide                                 |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Live same-project Architect owner                                                         | Repair author, renewals, owner history          |
| Plan blocked, cancelled or failed; no plan artifact                                       | Hold wording, cancel history, reservation count |
| Current task revision, project, no disposition                                            | Earlier receipts and fingerprints               |
| Exact latest attempt, owned session, existing native worktree, route                      | HEAD, staged or unstaged files                  |
| Idle worker on an input delivered to this attempt (or the repair's recorded native input) | Whether the last turn's check or capture failed |
| No pending input, form, permission, shell or child; no unresolved effect; scope free      |                                                 |

The `ATTEMPT_RESUMED` receipt records the native input and outcome. Prompt preparation reads that one
receipt and re-reads the owner and worker. An unsettled (`cancelling`) plan still refuses. A resume that
races a reassignment is re-read and applied once for its live Architect caller, as ordinary resumes
already do (`runtime-continuation.test.ts:616`).

## Tests

| Kept or added (`failed-check-resume.test.ts` unless named)                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Failed check after restart; failed again and resumed again; reconcile re-hold                                                                                                                   |
| Candidate capture failure; moved clean HEAD; staged and unstaged work accepted                                                                                                                  |
| Five rows of the first table; cancellation alone prompts nothing                                                                                                                                |
| Refused: foreign caller, foreign assignment, busy, pending form, running shell, changed route, changed input, missing worktree                                                                  |
| `runtime-retained-repair.test.ts`: fenced recovery with dirty work, unsettled cancel, uncertain effect, reservation that reached the worker, task revision/disposition races, native-input race |
| `authority.test.ts`: recovery after 1 and 2 Architect renewals                                                                                                                                  |

Dropped, because they asserted refusal from history: forged author, edited artifact in the stored
request, prompt-guard receipt wording, lineage-marker unit tests, and the two `transitionHistory` read
tests. Changed: the reassignment race now follows the advisory-owner contract. The fixture worker stages
work it finds, so dirty-checkout cases are no longer fixture failures.

## Checks

Committed main pins SDK 2.3.0; the worktree used its frozen lockfile.

| Command                                                    | Result                                                                                               |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `bun run verify`                                           | exit 0                                                                                               |
| `bun test --timeout 120000 src/runner/`                    | 1,218 tests, 14 fail, 2 skip                                                                         |
| The 10 files holding those failures, unchanged `ea4dac450` | the same 14 fail, by name; `no statement filters or joins a history table` lists the same statements |
| `bun run build:server` (worktree)                          | exit 0                                                                                               |
| `git diff --check`                                         | clean                                                                                                |

## Limits

- Not exercised in Desktop: no reload, no live command, no production SQL. The main checkout's `dist/`
  was not rebuilt, so the running plugin still has the old code until the next build and reload.
- Running and verifying attempts keep their existing hold comparisons.
- `retry` from a failed candidate is unchanged. LZ-306 was already retried and is unaffected.
- The main checkout's uncommitted SDK 2.4.2, recovery-detector and Tasks edits are not part of this repair.
