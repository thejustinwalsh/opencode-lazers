# Trajectory duration: measured root causes, 2026-11-29

Read-only. Times are **local (UTC−5)**, snapshot 10:15–10:20. Labels: **M** measured, **S** source, **H** hypothesis.

## Answer

1. **Changes (LZ-306) is blocked, not slow.** Of 198 min from dispatch to its 08:20:51 block, workers were
   active 41 min and models 17 min. Waiting, verification and recovery took the rest.
2. **The largest LZ-306 interval is 79 min with no worker** (06:47–08:06): the runner cancelled a resume it had
   accepted, then the effort went to the recovery proof. That fix is on main (`d30af9f74`) and loaded at 10:17.
3. **The current block is a different bug**, fixed on `fix/retained-failed-check-resume-r1`, not on main.
4. **LZ-293 is the opposite case**: 151 of 152 min active. 79 of 108M tokens came after 06:07, mostly on a test
   harness the Architect later removed.
5. **LZ-306's current work (legacy index) covers a case with 0 production instances of 96.** Two policy tests
   also reject it.
6. Project-wide, 85% of attempt wall time is real activity, and 83% of that is model time. Multi-hour runs are mostly
   **hundreds of steps at ~150k context**, not idle workers. The largest repeatable non-model cost is **Fallow**.
7. Nothing has run since 08:36 by design: the 08:28 maintenance pause, then the reboot. Not scheduler inactivity.

## How time was segmented

| Interval      | Source                                                     | Limit                                          |
| ------------- | ---------------------------------------------------------- | ---------------------------------------------- |
| Model         | `session_message` assistant `time.created → streamed`      | Includes provider queue and first-token wait   |
| Tool-only     | `session_part` `time.ran → completed`, minus model overlap | A human form appears as a long `question` tool |
| Native active | Union of model, tool and step spans                        |                                                |
| Runner phases | `runner_transitions.created_at`                            | Verify phases include effect gaps and reloads  |

Native records are in `opencode.db`; `tasks.sqlite` transitions and effects give the rest. Wall time is never
reported as model time.

## LZ-306 timeline

Plan `ee1e4c0d`, `gpt-6.1-terra/default`, admitted 05:01:59. Attempts 1–3 total: 166 + 22 + 20 tools, 20.5M tokens.

| From     | To       |      Min | Phase                                           | Evidence                                                                             |
| -------- | -------- | -------: | ----------------------------------------------- | ------------------------------------------------------------------------------------ |
| 05:03:16 | 05:03:56 |      0.7 | Worker                                          | 6 steps, no edits, "Task not completed"                                              |
| 05:03:56 | 05:06:52 |      2.9 | Verify unchanged base, cancel, resume           | Runtime verified a declared-incomplete turn                                          |
| 05:06:52 | 05:13:53 |      7.0 | Worker, model 2.9                               | `47932745`; Fallow 2.1                                                               |
| 05:13:53 | 05:25:31 |     11.6 | Task verify, then graph verify, same artifact   | Single-task plan                                                                     |
| 05:25:31 | 05:46:23 |     20.9 | Wait for Architect review                       | Architect active 11.1 of it, also on LZ-304                                          |
| 05:46:23 | 05:47:05 |      0.7 | Dispatch, two scope amendments                  |                                                                                      |
| 05:47:05 | 06:06:30 |     19.4 | Worker, model 7.4                               | `0c7542287`; 4 Fallow runs, 8.6                                                      |
| 06:06:30 | 06:18:55 |     12.4 | Verify + graph verify                           | Reload at 06:09: `No live LAZERS location`                                           |
| 06:18:55 | 06:22:56 |      4.0 | Architect review                                |                                                                                      |
| 06:22:56 | 06:35:38 |     12.7 | Worker, model 5.0                               | Answered question **4.1**; Fallow 2.1; `17146dc12`; question aborted by 06:31 reload |
| 06:35:38 | 06:44:01 |      8.4 | Verify, fails on worker's declared failing test | Worker had said "blocked"                                                            |
| 06:44:01 | 06:47:46 |      3.8 | Resume accepted, fenced 1 s later, cancelled    | "missing a valid owner/control authorization fence"                                  |
| 06:47:46 | 08:06:26 | **78.7** | **No worker**                                   | Recovery proof instead                                                               |
| 08:06:26 | 08:07:33 |      1.1 | Retry worker, model 0.6                         | 19 tools, 0 edits                                                                    |
| 08:07:33 | 08:09:53 |      2.3 | Verify unchanged candidate                      | Same failure                                                                         |
| 08:09:53 | 08:10:53 |      1.0 | Auto-repair worker, model 0.6                   | 17 tools, 0 edits                                                                    |
| 08:10:53 | 08:11:22 |      0.5 | Verify starts, takeover                         |                                                                                      |
| 08:11:22 | 08:20:51 |      9.5 | Architect takeover, shared with LZ-293          | Uncommitted edits                                                                    |
| 08:20:51 | 10:19    |      119 | **Blocked**                                     | Architect edits until 08:26:41; pause 08:28; form 08:29:58–08:35:57; reboot          |

Totals: 6 worker turns, all ended incomplete or blocked. 34 patches, 3 feature commits, 1 snapshot commit.
Six advice revisions. Verification phases 38 min (measured effects 26.5). Review wait 25 min.

```text
Fallow on LZ-306:  worker 13.4 + verify 6.4 + graph 3.9 = 23.7 min
Model time:        15.5 + 0.6 + 0.6                     = 16.7 min
```

Interventions: 1 rejection, 2 retained repairs, 2 resumes, 1 retry, 1 auto-repair, 4 scope amendments, 1 takeover,
2 worker questions (1 lost), 1 Architect question. The reload at 06:31 is the driver's; see the regression review.

## LZ-293 timeline

Plan `ba47071d`, `gpt-6-luna/max`. Admitted 11-28 14:37, dispatched 05:19:27: **14.7 h queued**. It became
dependency-ready at 00:09; the last 5.2 h was ready but undispatched; the 05:09 queue review names LZ-304 and LZ-306 reservations. It started one second after LZ-306 was accepted.

| Window      | Steps | Model min | Tokens M | Work                                                                     |
| ----------- | ----: | --------: | -------: | ------------------------------------------------------------------------ |
| 05:19–06:07 |   193 |      46.9 |     28.7 | Feature source: delivery, composition, roles, RPC                        |
| 06:07–06:45 |   150 |      32.8 |     23.5 | 19 of 23 patches touch `native-inheritance.test.ts`                      |
| 06:45–07:10 |   141 |      23.9 |     23.1 | Native binding and evidence                                              |
| 07:10–07:52 |   216 |      40.1 |     32.8 | 18 patches to `test/agents/native-inbox-client.ts`                       |
| **Total**   |   700 |     143.7 |      108 | 498 reads over 222 files, 279 greps, 15 `bun check`, 13 runs of one test |

Wall 152 min: active 150.8, tool-only 5.6. 6 compactions, 4 checkpoints/takeover notices, 1 host restart (07:44).
First edit came at +21 min. `c2e89eb52` removed the embedded prototype; `bf9ad4186` removed the SDK.
Declared check `bun test test/agents/` named a directory with nothing to run, which helped steer the harness (R4).
The detector raised `spend-without-file-change` at 06:06. Takeover started 1 h 45 min later.

## Other representative tasks

Attempt = first to last native step, so a retained wait counts as idle.

| Task      | Wall | Active | Model | Tool-only | Idle | Steps | Cause of idle (M)                                                        |
| --------- | ---: | -----: | ----: | --------: | ---: | ----: | ------------------------------------------------------------------------ |
| LZ-291    |  201 |    170 |   149 |        21 |   31 |   624 | 3 retained repairs; verify + review between each                         |
| LZ-285    |  151 |    143 |   119 |        23 |    8 |   431 | 1 retained repair                                                        |
| LZ-286    |  356 |    139 |   118 |        21 |  217 |   474 | Accepted 16:01; repair asked 19:22 after LZ-289 landed; dispatched 19:34 |
| LZ-297    |  127 |     92 |    82 |        10 |   35 |   285 | 2 retained repairs                                                       |
| LZ-296    |  198 |    198 |   160 |        37 |  0.5 |   851 | None                                                                     |
| LZ-290    |  187 |    185 |   165 |        19 |    2 |   714 | None                                                                     |
| LZ-299 #1 |  148 |    146 |   120 |        26 |    2 |   460 | None; failed a check, second attempt 27 min                              |
| LZ-304    |  108 |    107 |    97 |         9 |    1 |   406 | None; then 29 min from acceptance to integration                         |

All 26 native attempts started since 11-28 10:00: wall 2,381 min, active 2,020, model 1,685, tool-only 325,
idle 361; 1,045M tokens (mostly cache reads), 6,942 steps, 10,074 tools, 6.5 min in questions.

## Ranked time sinks

| #   | Sink                                       | Measured                                                                                                                                    | Class                                                            |
| --- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 1   | Step count on `gpt-6-luna/max`             | ~7,000 steps, ~150k tokens context each; time to first token is ~1.7 s median, so output dominates (LZ-293: 119 min streaming, 25 min TTFT) | Model cost, not a stall                                          |
| 2   | LZ-306 no-worker interval                  | 79 min; Auditor active 92 min/52M tokens and Architect 48 min/41M, 06:47–08:21, partly LZ-293                                               | Product bug, then driver and Architect steering. Fixed in source |
| 3   | LZ-293 after 06:07                         | 97 model min, 79M tokens, mostly removed harness                                                                                            | Task wording and steering                                        |
| 4   | Fallow                                     | Workers 192 min over 26 attempts since 10:00; verify 39 and graph 29 since 16:06. At most 59% of tool-only time                             | Ceremony                                                         |
| 5   | Review and repair loops                    | LZ-306 25 min wait + 38 verify; LZ-291 31 idle; LZ-297 35 idle                                                                              | Ceremony; some found real defects                                |
| 6   | Queue behind dependencies and reservations | LZ-293 14.7 h total; LZ-290 12 h; LZ-296 5.3 h                                                                                              | Dispatch; not native activity                                    |
| 7   | Reloads while working                      | 22 tool-catalog drops across 8 tasks; 1 lost question; `No live LAZERS location` plan-step failures at 4 times                              | Driver                                                           |
| 8   | Time to first edit                         | 257 min over 26 attempts (median ~10)                                                                                                       | Rediscovery; some is needed reading                              |

Concurrency since 11-28 16:00 (native workers active at each minute): 0 for 191 min, 1 for 391, 2 for 463, 3 for 50.
Capacity is three. Re-reading is large but not mostly waste: LZ-290 566 reads over 173 files. LZ-293's 13 runs of one
test and 846 read/search calls are the clear repetition.

## Corrected, loaded, or still broken

| Item                                                                              | State                                                                                                                                                    |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Failed retained repair resumes (R1)                                               | On main `d30af9f74`. Boot at 10:13 ran the 08:02 bundle without it. Rebuilt 10:17:36, reload logged 10:17:37; `stoppedRepair` is in `dist/server.js` (M) |
| Takeover scope instruction (F1), uncertain effects (F2–F4) and renewals/takeovers | `c53247ac2`, `0092c4779`, `fcaefe6fe` on `fix/retained-failed-check-resume-r1`; merge tree with main is clean. **Not on main, not in the bundle** (M)    |
| `No native worker to instruct` text in bundle                                     | 0 matches (M); `commands-scope.ts:248` still selects takeover attempts on main                                                                           |
| Reload                                                                            | Built from a dirty main checkout, so the bundle also holds Root's uncommitted edits                                                                      |
| Reboot                                                                            | Kernel boot 09:34:22; service log ends 09:31:27, next start 10:13:21. You reported ~10:03; both kept                                                     |

Service RSS 3.28 GB at 5 m 42 s uptime (10:19, one sample). Not attributed here.

## What is left in Changes

| Acceptance               | State                                                                                                |
| ------------------------ | ---------------------------------------------------------------------------------------------------- |
| `pre-landing-identity`   | Done in `47932745`, tests passed at verify. Production has 0 registered targets, so unexercised live |
| `automatic-landed-heads` | Mostly done: bounded stream, baseline lookup, automatic paging. **Defects below**                    |
| `bounded-live-lifecycle` | Partial. Missing assembled-control cases: live landing, context change, abort, dispose, reconnect    |

Current takeover diff, `ecb081ce`, **uncommitted**: `transition-indexes.ts`, `source.ts`, `code-review-integrations.ts`
plus three test files. Base `df191d563` is 37 commits behind main; its merge with the recovery branch reports no
conflict. Five focused files run here at 10:18 without changing the checkout: **4 pass, 4 fail**.

| Failing test                     | Cause                                                                                                                               |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `identity-predicates` :144       | Rule: no stream source may name `runner_transitions`. Advice v5 authorized a `runner_transitions` index and merge, which leads here |
| `identity-predicates` :90        | Adds a fourth hit; three are already on main                                                                                        |
| `retained-integration-index` :38 | Its own test saw `inTransaction` true during spawn                                                                                  |
| `retained-pages` :39             | Test deletes a node and hits a foreign key                                                                                          |

**The legacy detour is over-constrained (M).** Production has 96 `TASK_INTEGRATION_RECORDED` rows, all without
`targetID` and all present in `task_events` with artifact and head. No row has lost its plan node. The most on one
task is 4; the window is 50. Both `code_review_integrations` and target tables have **0** rows: every landing here
used `legacyTaskIntegration` (`integration/record.ts:66`), so no proven landed head exists to choose yet.

**Paging defect (S, and in the built GUI bundle).** `panel.tsx:358` reassigns `slideIntegrations`, but `panel.tsx:1041`
passes it as a plain identifier, so Solid passes it once (`slideIntegrations:le` in the d4caf991 GUI bundle). After a
task or transport change the control can call a stale function. Not exercised at runtime. Fix: pass
`(direction) => slideIntegrations(direction)`.

## Shortest route to finish Changes

1. Merge `fix/retained-failed-check-resume-r1` into main, build, reload once. The plan's existing scope
   effect then settles (its review says F1 and F4 do this), and takeover attempt `9ffa9743` keeps its checkout.
2. Read legacy landings from `task_events` (existing `task_events_task` index). Drop the `transition-indexes.ts` and
   `source.ts` edits and the two tests that only serve them. This satisfies :144 and adds no migration. **This
   reverses advice v5 and needs one owner decision**, because a removed plan node would hide its landing.
3. Fix the `slideIntegrations` line; add one assembled test covering task switch, live insert and dispose.
4. Run the five declared checks, submit the takeover, integrate. Desktop walkthrough stays Root's.
5. LZ-293, independently: one conflict, in a docs file only (`retained-recovery-current-authority`, same with the recovery branch).
   Its checks passed at 08:18 on the content committed as `bf9ad4186`; the remaining gap is one real managed-worker inheritance probe.

## Minimal corrections (no new gates)

| Where                                                 | Change                                                                                                                                                  |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/implementor.md:76`                               | Stop requiring `lz-fallow-audit` in the worker's finish steps; the runtime audits after it. Largest measured saving; a finding then costs a repair pass |
| Plan verification (`graph-verify:*`)                  | Skip the graph run when the plan has one task and its artifact is unchanged. LZ-306 spent 6.9 min there                                                 |
| `WORKER_STOPPED` with no commit and an unchanged tree | Return it to the Architect without verifying the base; LZ-306 did this 3 times                                                                          |
| Takeover start                                        | Do not take two takeovers in one Architect thread; the Architect alternated 293 and 306                                                                 |
| Driver                                                | Batch reloads; read pending forms after each, and re-answer any cancelled one                                                                           |
| Task specs                                            | Name existing check paths. LZ-306 packed three broad acceptances into one task and no worker turn finished them; do not split it now                    |

Not recommended: more reservations, caps, or fingerprint checks.

## Unmeasured

| Gap                                                 | Missing field                                                     |
| --------------------------------------------------- | ----------------------------------------------------------------- |
| Provider queue vs compute inside model time         | Provider start time; only created/first token/streamed exist      |
| Human wait outside the `question` tool              | No form opened/answered event per attempt                         |
| Why a given Architect turn started late             | No queue-position or thread-idle stamp on review requests         |
| Cost of each reload to a running worker             | No attempt-linked reload event; catalog-drop messages are a proxy |
| Capacity slots in use, distinct from active workers | Not sampled                                                       |
| Auditor and Architect effort split by task          | Shared sessions; no task attribution                              |

Only this file was written; scratch scripts are in `/tmp/traj`. Not run: the full suites, GUI or Desktop.
