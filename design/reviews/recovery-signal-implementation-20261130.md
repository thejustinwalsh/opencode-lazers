# Recovery checkpoint and Architect signal: implementation report

Branch `recovery-checkpoint-repair`, tip `78f79e8e7`, clean, an ancestor of main. Root integrated it and added
`73288aa8c`. Nothing here was activated, pushed or released by me; no live database was written. I opened the live
`tasks.sqlite` read-only (`mode=ro`) for a query-plan and timing check.

## Commits

| Commit             | Content                                                                                                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `ea183326c`        | `steerWorker` parameters (description, metadata, agent, last-moment `confirm`); `steeredMessage`; `firstCompletedStepAfter` |
| `7a834bea2`        | Checkpoint `intent` and `check`; runtime status authority; seen recorded apart from answered; paged control history         |
| `6ce2d7143`        | Detector, corrections, brief, worker accounts, bundle, health notice, delivery, tools, tests                                |
| `78f79e8e7`        | Guidance and docs, rewritten rather than appended                                                                           |
| `73288aa8c` (Root) | Pass-then-fail fix and test, health wording, idle-churn and prompt assertions                                               |

Signed, configured identity, no trailers. The first three type-check on their own. Local WIP commits were squashed before
integration; none was published.

## Behavior

```
tick: observe seen -> rules -> health notices -> bundle -> ask for accounts      (each step contained)
                        |                          ^             |
                        v                          |             v
              concern versions            answer in item key <- response row + wake
```

| Area            | What it does                                                                                                                                                                                                                                        | Where                                                      |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Failing command | 6 failing runs of one exact command/workdir with no pass raise one task-wide concern; a shrinking failing set does not; its own pass closes it                                                                                                      | `detector.ts` `evaluateChecks`, `openConcerns`             |
| Account         | One status request per runtime concern, as the runtime actor, busy session only, `resume:false`; a `prepared` request is sent after a reload, `unknown` never resent and settled from the transcript                                                | `worker-accounts.ts`, `checkpoint-delivery.ts`             |
| Seen            | A completed assistant message listed after the steered one; no reply needed; first observation stands                                                                                                                                               | `host-messages.ts`, `recordCheckpointSeen`                 |
| Answer          | Newest answer is part of the bundle item key, so it survives reload, other outcomes and an earlier decision; once decided, told once                                                                                                                | `recovery-bundle.ts`                                       |
| Bundle          | Running and stale work have separate headings; no idle age for workers; items already read are named only, unread ones restated in full                                                                                                             | `recoveryBundleText`, `outcome-delivery.ts`                |
| Health check    | 60m worker time, once per task over all plans, recorded approval waits excluded; version 1 is absent from struggle views and retention holds; own outbox row with a deterministic id; its account appears in the focused read with no second notice | `recordHealthCheck`, `raiseHealthChecks`, `readWorkerTime` |
| Correction      | Architect, `intent:"correction"`, identified check (or its concern's own), seen. A run that starts afterwards, after an edit or finished turn, failing the same way: one `assess` version, independent of doubling, across attempts                 | `corrections.ts`                                           |
| Facts only      | Status requests, unclassified checkpoints, in-flight runs, reruns with no change, improved or changed failing sets, exits 126/127                                                                                                                   | same                                                       |
| Size rules      | Ask for assessment (`assess` or `steer`); `verifyTakeoverTokens` removed; only the user's spend ceiling advises takeover                                                                                                                            | `evaluateRules`                                            |
| Brief           | Failing runs with output, corrections and results, account, edits, time and token limits; shared by bundle, `lz-inspect-recovery` and takeover facts                                                                                                | `brief.ts`                                                 |

No new table, runner, timer, model call or gate. A concern may now be checkpointed on a later attempt of the same task
(before: only its first attempt). Architect checkpoints also no longer start an idle worker.

Two changes beyond the request: a queued unread recovery bundle used to be cancelled and lost when another outcome
replaced it, and is now restated; `runtime-fallow-review.test.ts` asserted the old result and was changed to match. The
`recovery-bundle.test.ts` fixture moved to `recovery-bundle.fixture.ts`.

## Tests

**Completed by me**

- `bun run verify`: passed on the final tree.
- On merged main `bbfd9afba` plus this work, just before the commits were recomposed to the same tree: `src/recovery`,
  `src/progress`, `test/recovery`, `src/retention`, recovery-bundle, context-stubs, runtime-fallow-review,
  runtime-takeover, runtime-delivery: **396 pass, 3 fail**. The 3 are in the baseline-red list.
- Mutation checks on `recovery-signal.test.ts`: 16 edits. 15 were caught at first; the retention edit was not, its
  assertion was too weak, I replaced it and the edit is now caught. The suite was mostly written after the code, so
  this stands in for red-first evidence.

**Reported by Root, not by me**: verify and 147 tests across recovery-signal, idle-churn, host-messages,
recovery-bundle, registered controls and native adapters.

**Baseline-red**: failed the same way on an export of main `bbfd9afba` and on this branch, files run alone.

| File                                   | Test                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------ |
| `architect.test.ts`                    | packaged definition registers a missing primary agent                                      |
| `tool-signature.test.ts`               | no uuid regex; pinned tools                                                                |
| `progress/native.test.ts`              | replacement recovery, suspended get and suspended context (2)                              |
| `progress/stale-reminder.test.ts`      | reminder is advice on a failure too                                                        |
| `cleanup-convergence.test.ts`          | bounded native fallback, external dirty edit                                               |
| `runtime-start-routes.test.ts`         | disposed follower Start                                                                    |
| `native.test.ts`, `idle-churn.test.ts` | red then (idle 70 on main, 71 here against `< 70`); Root has since changed both assertions |

**Not green: the full suite was never completed.** Both whole-suite runs were interrupted, and they wrote the same log
(`/private/tmp/lz-recovery-checkpoint-fullsuite.log`), the first while I was still editing. It has no summary line and
proves no pass. It also lists failures I never compared with main, so they are **unclassified**, not excused:

- `runtime-combined`: reviewed combined merge removes only owned worktrees
- durable outbox survives process death; uncertain dispatch stays blocked
- registered trajectory tool is permission-first; one window and a continue marker
- independent native-tool connections racing; shared review consumer RPC contracts
- seven chart/ranking/settings GUI tests (plot SVG, whisker, log scale, frontier, empty plot, ranking, Settings model)

The outbox, dispatch and combined-merge ones touch code near this change: check those first.

## Actual limits and follow-ups

1. **Ledger cost, still in main.** `readCheckLedger` filters on `task_id`, which no index covers. Read-only timing on
   63,140 live rows: one 128-row page about 87ms, against 2ms when selecting the task's attempts by `attempt_n`. Every
   further page repeats it, per running task per tick. Use
   `attemptIn(db, "SELECT id FROM runner_attempts WHERE task_id=?")`; its test fixture needs a `runner_attempts` table.
2. **Root's new health wording says to check current activity in the brief, but the brief has no live busy reading.**
   It carries recorded time, edits and runs. Bundle items say only `worker present|missing`.
3. **In-flight step.** Seen follows transcript order, so a step listed before the message does not count. A step
   created before but listed after it has no test. `time.created` is read as a number; Root's live probe agrees, and a
   DateTime representation is not covered.
4. **Scan.** Unseen checkpoints are paged each tick from the first one. Settled tasks cost rows but no native read; an
   unsettled one costs one message lookup, and a transcript read once the message is present.
5. **Threshold 6** uses the code review's table (31 of 34 accepted sessions at 5 or fewer; 3 at 7 or 8). I did not
   replay it: old rows lack exits, and `replay-concerns.ts` has only the new rule names, always 0.
6. A repeated ordinary nonzero exit (`grep`, `git diff --exit-code`) can still open a concern. It says "failing runs",
   names no cause, and asks for `steer` or acknowledge.
7. Masked exits, background commands and shell inside `execute` have unknown outcomes. Edits made through the shell
   are not observed; a finished turn counts instead.
8. Worker time includes app downtime and background waits. Approval waits with no recorded end are counted and reported.
9. A check that passes closes its concern when read; the stored Tasks row refreshes with the task's next change.
10. At activation, running tasks already past 60m each get their one notice (coalesced per Architect), and old answered
    checkpoints on unsettled tasks may surface once.

## Live-unobserved

Everything: real steering and `steeredMessage` against the host, a worker answering a status request, the resulting
Architect wake, the health notice in Desktop, a recurrence on real work, the brief's usefulness, reload behavior, and
the false-notice rate. Root owns the final combined tests and activation.

Scratch exports and scripts of mine under `/private/tmp` were removed; no extra worktree was created. Logs were kept.
