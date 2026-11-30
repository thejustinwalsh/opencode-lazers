# Plan work closure review: N1-N9 (2026-11-29)

Read-only. No repository edit, commit, server, live DB or worker access. Scope: N1-N9 only.

**The source was not frozen while I reviewed.** My first run found N9 open. Between that run and the next,
`worktree-cleanup.ts` and `runtime-journal.ts` changed and `plan-cleanup-races.test.ts` appeared, fixing that failure.
Every result below is from the later revision, identical before and after the final runs: combined hash of changed `src`
files `3cd3b1de` (`worktree-cleanup` `5697cf22`, `runtime-journal` `105ab96d`, `plan-step` `12f0644a`,
`plan-machine` `5c0ebbbd`, `cleanup/facts` `157b3e36`, `outcome` `c1b1e96e`). Earlier results are not used as evidence.

## Verdict

7 closed; 2 open, each with a one-place correction. D1 pending. No High defect remains in N1-N9.

|                                | State           | Evidence on this revision                                                                                           |
| ------------------------------ | --------------- | ------------------------------------------------------------------------------------------------------------------- |
| N1 repeated cleanup notices    | Closed          | Two kept worktrees, 4 due passes: holds, notices, version stay 1, 1, 17. Cancellation mode asserted                 |
| N2 failed task's hold          | Closed          | Hold released; independent sibling dispatches with one slot; 1-3 tasks probed                                       |
| N3 retry loses prerequisite    | Closed          | a -> b kept; b not started while a runs. Asserted                                                                   |
| N4 old combined artifact       | Closed          | `null` right after retry; failing combined check holds and `resume` works. Asserted                                 |
| N5 late hold over cancellation | Closed          | `missingEvidence` asserted; failing dispatch, alone and with a second task active, probed: no `BLOCKED`             |
| N6 cancel after landing        | **Partly open** | Command refused; plan, `main` and dependent's `afterPlans` intact. Notice text still advises it                     |
| N7 cancelled shapes            | Closed          | Failed-then-cancelled `retry` and `resume` start a worker; unstarted after acceptance retries and is accepted again |
| N8 due check                   | Closed          | Change on a later worktree seen while the first is not due. Asserted                                                |
| N9 moved plan                  | **Partly open** | Cleanup no longer strands; it probes on every tick instead                                                          |

## Open

### N9. An abandoned removal makes cleanup run on every tick - Medium [probe]

`readCleanupFacts` takes `removalsByWorkspace.get(workspace)?.[0]`, the oldest removal, which is now the permanent `failed` one.
It has no `retryCheckedAt`, so `worktreeCleanupFactsChanged` answers `true` each tick. `cleanupWorktrees` skips failed
removals; the facts reader does not.

```
                                     native worktree listings per idle tick, clock not moving
kept worktrees, no abandoned pass    0 0 0 0
same, after one abandoned pass       2 2 2 2
facts: ["failed", undefined]  ["held", number]
```

Each such pass probes all the plan's kept worktrees (status, sessions) until the first is removed. Plan state and notices do not change.

```ts
// src/runner/cleanup/facts.ts: same rule as cleanupWorktrees
if (effect.kind !== "worktree-remove" || effect.state === "failed") continue
```

`pending` is unaffected: it looks only for `completed`. Assertion to add in "a plan move during native cleanup...": no native
listing on a second idle tick. That test passes with this defect.

The stranding itself is closed, including abandoned rows recorded before `superseded` existed (probed by removing that flag).

### N6. The cleanup notice text still says to cancel - Low [read]

`allowedActions` is corrected to `integrated`, `reconcile`. The instruction in the same notice, `src/runner/outcome.ts:117`,
still ends "...or cancel the plan", which the command table refuses. Delete that clause.

## Pending

**D1, not solved: awaiting the user's policy.** Still reproduces: shared plan, a cancelled after its commit, b accepted;
`plan.artifact` contains `a.txt`.

## Checked, not a defect

- Two tasks failed with the same reason, one cancelled: the shared hold releases, independent work runs, then the other failure is
  held again as `Task <id>: ...`. That decision is not lost.
- `hold` declining returns `false` inside the transaction, so no transition or notice is written.
- The convergence assertion now counts only `CLEANUP_BLOCKED` and `cleanup-blocked` notices, plus plan version. This matches the stated intent.
- The schema install in the fixtures is the production extension; their tests now run and pass.

## Evidence

`/Users/tjw/.bun/bin/bun test --timeout 120000 <file>`, all passing on `3cd3b1de`: `plan-work` 5, `plan-work-races` 16, `plan-cleanup-races` 2,
`plan-work-runtime` 4, `plan-commands` 4, `task-cancel` 6, `cleanup-convergence` 3, `cleanup/runtime` 1, `failed-resume` 3, and the
cancelled-sibling adoption test. The full `adopted-descendant` file (26) passed on the earlier revision only.

Probes, print-only: `/private/tmp/lz-plan-work-probe/{follow,closure,n9}.test.ts`, and `probe.test.ts` P1 for D1. Not run: other suites, typecheck,
lint, Desktop. I did not verify which bundle Desktop has loaded.
