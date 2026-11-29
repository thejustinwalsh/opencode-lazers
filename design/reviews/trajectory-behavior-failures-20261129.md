# Trajectory behavior failures, 2026-11-29

Read-only. Companion to [the duration report](trajectory-duration-root-causes-20261129.md), which measured time; this
reads the calls. Local time (UTC−5). **M** measured in `opencode.db`, `tasks.sqlite` or transcripts, **S** source,
**J** judgment. Token figures include cached input. Scope: the 26 native attempts since 11-28 10:00 (10,074 calls),
read closely for LZ-293, LZ-306, LZ-291 and controls LZ-301, LZ-302; plus four external Opus transcripts to about 10:33.

## Answer

1. The detector was right and early on LZ-293. Steering **reversed the worker's correct retreat**, and the 65
   minutes that followed produced an adapter the takeover deleted.
2. LZ-306 was advised into a design that an existing repository test forbids. That test was in none of its checks.
3. LZ-306's worker stopped early on all six turns. Runtime accepted two artifacts whose authors said "incomplete".
4. Steering that worked carried something to run. LZ-302 went from message to passing probe in 70 seconds.
5. Fallow's worker run earns its place: 16 of 23 first runs found errors (two zero-edit retries excluded). The waste is reruns, not the first run.
   **This corrects the duration report**, which suggested removing it.
6. Rereading is mostly compaction loss: 91–95% of reread unchanged lines in the four large attempts followed one.

| #   | Pattern                                | Avoidable (basis)                                                                                  | Cause                                                |
| --- | -------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| P1  | Steered back into an abandoned harness | ~65 min, 55M tokens (window; its harness was deleted)                                              | Architect steering, then task wording                |
| P2  | Advice and scope exclude the right fix | ~30 min worker, verify and takeover edits (turns that only served it)                              | Architect tasking                                    |
| P3  | Worker ends before the work does       | ~29 min verifying declared-incomplete work, ~25 min review wait, ~1.1M tokens on 3 zero-edit turns | Model route suspected; prompt and runtime contribute |
| P4  | Polishing after green                  | up to 42 min, 22.5M on LZ-291; 25 min of reruns overall                                            | Prompt order                                         |
| P5  | Facts lost at compaction               | up to 268k fresh read tokens on LZ-293; 731k repeat task fetches overall                           | Host compaction, product tool                        |
| P6  | Broad baseline comparison              | ~30 min of runner suites against 95 s decisive                                                     | Driver-agent method                                  |

Rows overlap other costs and must not be summed. P3's minutes are largely already in the duration report's verify rows.

## P1. LZ-293: the useful signal was answered with prose

Attempt `4db96032`, `ses_55021ddde4bf4cd185b6831b72d33d22`, `gpt-6-luna/max`.

| Time           | Event                                                                                                                 | Observed effect                                        |
| -------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| 05:48:57       | #208 `bun test src/agents/ …`: 39 pass, 0 fail                                                                        | Feature works at +29 min                               |
| 06:06:53       | Concern `01ad064f`: `spend-without-file-change`, recommended action **takeover**                                      | Architect chose to steer                               |
| 06:13–06:34    | 13 runs of `native-inheritance.test.ts`, **0 passes**; three take 62–64 s                                             | Harness never dispatched a worker                      |
| 06:18:28       | Checkpoint 1 `msg_22706a23c001cjwt1tkNqUGy3S`: use the Effect SDK; "bank useful source"                               | Adapter fixed at 06:20; 8 more failures; **no commit** |
| 06:42:59       | #507 `call_fa24e282f82041b095ce9f08e2d917de` **deletes the harness**, removes the SDK, writes the blocker note        | Correct retreat, unprompted                            |
| 06:45:58       | Checkpoint 2 `msg_227204a0c001AYo83xvuxsVp1o`: build an in-process SDK binding                                        | Worker re-adds the SDK                                 |
| 07:04–07:24    | `native-inbox-client.ts`: 14 failing `bun check` runs before a pass; "2 errors" in 8 straight runs, 07:21:21–07:23:27 | Types only, nothing exercised                          |
| 07:24:33–07:50 | **229 calls, 144 steps, 22.2M tokens, 0 edits** (#783 on)                                                             | Reasoning titles repeat "Building test fixture"        |
| 07:46:00       | Checkpoint 3 `msg_22757358f001dw0V8Gd4s5xldG`: "bank … now"                                                           | No commit in 5 min                                     |
| 07:50:33       | Concern `492ca007`: 223 calls since the last file change                                                              | Takeover already requested at 07:50:12                 |
| 07:51:11       | Takeover notice; worker commits `956abba60` as its first command after it                                             | First commit, at +152 min                              |
| 08:00:30       | `c2e89eb52` removes the adapter (372 lines)                                                                           | `bf9ad4186` (08:19) then removes the SDK               |

```text
06:42:59 delete failing harness      <- worker's own correct decision
06:45:58 steer: build the binding    <- 207 steps, 33.0M tokens
07:24:33 types compile               <- 144 steps, 22.2M tokens, 0 edits, 0 tests
07:51:11 commit, only when taken over
```

**Causes.** Task: acceptance `actual-native-inheritance` demanded native model-request evidence and
`create: test/agents/` named that fixture, so the harness was assigned rather than invented. Advice v2–v3 then
designed the binding. Model: it followed neither "bank" request. Prompt: `implementor.md` puts commit after checks,
and the fixture was a check. Compaction: the 06:25 summary lost the "bank" instruction of 06:18.

**Contrary.** Checkpoint 1's diagnosis was correct. Typing fixes at 06:49 survived. The takeover found real defects
(`bf9ad4186` preserves native instructions), so "39 pass" was not done. A harness is not itself the error:
**LZ-303 also spent 34% of its calls in `node_modules`, failed one test 8 times, deleted 2 files, and was accepted.**

**Correction.** Act on the detector's existing recommendation. If steering instead, send one runnable check and the
expected next result. When a worker records a retreat, confirm it and ask for the commit; do not reopen it.

**Outcome check.** After a checkpoint, the next edit _or_ named check result changes. Delivery and
`lz-respond-recovery-checkpoint` do not count: both LZ-293 replies were accurate and neither changed the trajectory.

## P2. LZ-306: the fix was outside the scope, the advice was outside the rules

Attempt `d800d77e`, `ses_111cbe115bb14a85a4c1885d14c5c6ab`, `gpt-6.1-terra` with no variant.

```text
06:12:46 advice v4: keep legacy rows; declare every "transition table read"
06:23:58 #109-114  join written; 3 pass at 06:24:36
06:24:47 #115      EXPLAIN: scan of runner_transitions plus temp sort
06:25:15 #120      worker reverts its own source edit
06:25:20 #121      asks for an index; form open 4.1 min
06:29:24 answer    use task_events, "exercise membership edges"
06:29:59-06:30:37  3 failing runs, 2 fixture rewrites; concludes a removed node loses the row
06:31:01 #132      second question, aborted by reload
06:37:37 advice v5: authorize a runner_transitions index and merge
```

`src/runner/identity-predicates.test.ts:120-160` says stream sources never name `runner_transitions`; they read a
projection such as `task_events`. No declared check runs `src/runner/`. The worker could not see the rule, and v5
authorized breaking it. The takeover candidate later failed that test (duration report).

The scope listed neither `src/events/**` nor the third option: fix the projection so a landing outlives its node.
The external Changes process found that in **3 minutes** by reading `task-events-refresh.ts` first (10:24:00 to reds at
10:26:56 "only landings outlive a plan node"; policy rule green at 10:26:59). It was not finished when read.

**Contrary.** The worker's EXPLAIN was good work, and its counterexample was requested by the Architect's answer.
The external process later added an index too, on `task_events`. Production has 0 such rows (duration report).

**Runtime detail (M, S).** The worker left `legacy-window.test.ts` untracked and red on purpose. `artifacts.ts:496`
committed it as `df191d563`, "snapshot **verified** candidate", before verification. Both retries inherited the red test;
the auto-repair was told "fix every failing check". The name is wrong; the failing check itself was honest.

**Correction.** Architect: before advising a table or API, grep tests for its name, and add the matching policy test to
`verification`. When the worker's evidence names a projection defect, offer "fix the projection" with its path.
Rename the snapshot commit to `snapshot candidate`.
**Outcome check.** A scope or advice amendment is followed by a passing declared check in the next turn.

## P3. LZ-306: stopping is not finishing

| Turn     | Tools / edits | Ending text                             | Next                                    |
| -------- | ------------- | --------------------------------------- | --------------------------------------- |
| 05:03:25 | 5 / 0         | "Task not completed"                    | Verify the unchanged base               |
| 05:07:14 | 31 / 5        | "remains incomplete"                    | **ACCEPT** 05:19:26; review wait 21 min |
| 05:47:05 | 67 / 19       | "repair remains incomplete"             | **ACCEPT** 06:15:05                     |
| 06:22:56 | 45 / 10       | "blocked pending an Architect decision" | Verify; fail on its own red test        |
| 08:06:34 | 19 / 0        | "Task incomplete"                       | Verify; automatic repair                |
| 08:09:56 | 17 / 0        | "Task incomplete"                       | Takeover                                |

The three zero-edit turns share a sequence: read, report progress, stop. The last two also ran Fallow on an untouched
tree (#18 `call_d7a5d75ef4fd43a7867efe0952c9aea5`, #15 `call_f4fcc74904cc4158916765c6f9f9d8f7`).

**Causes.** Route: every `terra` attempt in the database is LZ-306, all without a variant (project mapping for persona
`ui`). `luna/max` turns in the sample nearly all end claiming a commit. **One task cannot separate model from task (J).** Prompt:
`implementor.md` describes finishing but never says when finishing is allowed. Delivery: the 08:06 retry prompt
omitted the recorded RETRY reason (`verification-review.ts:683` adds it only on resume); advice v5 did arrive. The same
packet authorized `src/runner/transition-indexes.ts` and listed `src/runner/**` as "off limits".

**Contrary.** Advice v1 worked: first patch 37 s after the 05:07 prompt, its 31 calls ending in a tested commit.
Turns improved on named defects; they stalled on "complete ALL remaining".

**Correction.** One sentence in `implementor.md`: _"End your turn when every Done-when item is implemented and checked,
or when a specific command or missing permission stops you; name it."_ Include the RETRY reason in its prompt. Subtract
authorized paths from the printed protected list. For a turn declared incomplete, return to the Architect instead of
verifying; that needs an explicit `remaining` field on `lz-report-progress`, not prose matching.
**Outcome check.** Share of worker turns ending with Done-when items open and no named blocker, per route.
Try the next `ui` task on a variant before concluding anything about the model.

## P4. LZ-291: 42 minutes after green

`ses_9e66923716ea458c92572ebd26280e1c`. #562, 13:46:23: 106 pass. Commit 14:28:03. Between them: **144 steps, 43
patches, 22.5M tokens, 6 Fallow runs**, and one new failure from the refactor (#636, resolved by a test edit).

The first run, at minute 84, reported 6 introduced complexity errors. 14:19 passed; two more runs followed for
hook and export cleanup. Review then found four product defects. The self-pair baseline filter existed at 13:13 (#349)
and the refactor copied it into `since-options.ts` (#585) with new tests that did not question it. **Fallow did
not create the defect.** It spent the attention on structure while behavior was still wrong.

| Worker Fallow, 124 runs, 26 attempts                                  |        Count |          Min |
| --------------------------------------------------------------------- | -----------: | -----------: |
| Verdict fail / warn / pass (5 others unparsed)                        | 28 / 45 / 46 | 44 / 68 / 72 |
| No code edit since the previous run                                   |           16 |           21 |
| No edit at all in that attempt                                        |            4 |            4 |
| **First run of an attempt found errors** (zero-edit retries excluded) | **16 of 23** |              |

Example: LZ-306 #88 and #96 reported the same warning on `resolveLandedHead`; clearing it took three 2-minute runs,
though the guidance allows leaving a warning with a reason.

**Correction.** Keep one run. Change `implementor.md:76` to: run it once when the code first compiles, rerun only
after fixing an _error_, never for a warning or a docs edit. **Contrary:** errors would return in a repair pass anyway,
so some of the 42 minutes is moved rather than saved.
**Outcome check.** Minutes and patches from first green to commit; review defects per attempt must not rise.

## P5. Compaction loses facts, not paths

| Attempt          | Lines read | Reread unchanged | After a compaction | Compactions |
| ---------------- | ---------: | ---------------: | -----------------: | ----------: |
| LZ-293           |     51,314 |              38% |       94% of those |           6 |
| LZ-291           |     54,920 |              38% |                93% |           7 |
| LZ-290           |     75,599 |              44% |                95% |           8 |
| LZ-296           |     49,389 |              25% |                91% |           7 |
| LZ-301 (control) |     12,390 |              11% |                86% |           1 |
| LZ-302 (control) |      4,697 |               1% |                  0 |           0 |

`read` calls only; LZ-306 used shell `cat`/`sed`, so its 0 is not evidence. Exact duplicate calls are rare (22 in
LZ-293): models reread _ranges_. Some rereading is needed to edit, so treat it as a ceiling.

Summaries list files and goals, not signatures, ruled-out designs or the Architect's latest instruction. Workers also
refetch the task: 83 fetches by 26 attempts, **48 right after a compaction**. Each returns about 51k characters and,
in the LZ-306 packet, 77% is the repository map. `format:"instructions"` is no smaller. Repeat fetches: 731k tokens.

**Correction.** Second and later `lz-get-task` in one session: omit the map unless asked. Put the current checkpoint
instruction in the existing keyed session-instruction entry (already used for scope) instead of only a synthetic message.
**Outcome check.** Repeat-fetch tokens; whether the next commit or check follows the checkpoint _after_ a compaction.

## P6. Baselines: small and repeated beat broad and once

XState process 4532, `b4a0175b-…` (with its forked parent):

| Call                 | What                                                        | Result                                           |
| -------------------- | ----------------------------------------------------------- | ------------------------------------------------ |
| `…rrgrY2TU` 08:50:37 | Full `src/runner` on base, 584 s                            | Baseline in `/private/tmp`, lost at reboot       |
| `…kt1PdUBk` 09:16:22 | Full suite after, 625 s                                     | 14 fail; one new name                            |
| `…Wqg1ua7D` 09:27:13 | Checked out the baseline **in its own worktree** to compare | Cut off by reboot; found detached                |
| `…NpwnnRh5` 10:10:17 | One test ×20 on three revisions, **95 s**                   | 3/20, 4/20, 3/20: **not a regression**           |
| `…3vfZp3tL` 10:12:05 | Full suite again, 572 s                                     | 14 fail, different names                         |
| `…vXyYUBr7` 10:21:44 | Nine-file compare; zsh made the list one argument           | 0 tests, printed `IDENTICAL`; caught in 1 s      |
| `…ZnzzGNBX` 10:22:07 | Same compare, array, 147 s                                  | 14 v 14, **different tests**: not set-comparable |
| `…gisG3tLt` 10:24:40 | Twelve more directories                                     | Exit 137; result unknown                         |

The suites ran while other writers were testing, so failures vary with load. Full suites were reasonable once for
discovery. They could not answer "is this mine?".

**Contrary.** Repetition also stops wrongful dismissal: memory process 4775 measured **5/14 failures against 0/14** and
refused to call it a flake (10:30:56). Its answer was still open when read. LZ-302 separated its own break from load in 1–2 s runs.

**Hazard (M).** LZ-302 used `git stash` for baselines in 13 calls. The driver's live probe read the stashed
tree and passed wrongly (`msg_225969fd3001RjTcELKBWR8DuY`). `refs/stash` is shared by all linked worktrees. No lost work seen.

**Mini-skill (compare a failing test):**

```zsh
base=~/.cache/lz-base; rm -rf $base && mkdir -p $base       # survives reboot; your tree stays put
git archive <sha> | tar x -C $base && ln -s $PWD/node_modules $base/node_modules
files=(src/a.test.ts src/b.test.ts)                         # zsh: array; quote '--include=*.ts'
for d in $PWD $base; do for i in {1..20}; do (cd $d && bun test --timeout 120000 $files -t "name" 2>&1 | grep -E '^\(fail\)|^Ran '); done; done
```

A count is valid only beside `Ran N tests`, N > 0. Process 4775 used the archive form in `/tmp` successfully; this exact
version was not run. **Outcome check.** Suite minutes per attribution decision.

Other external processes: zsh `no matches found` at least 10, 8, 9 and 13 times (XState, memory, foundation, Changes; includes
inherited fork history), **0 in native workers**, so it belongs in the external driver's brief only. Foundation 38449
(red tests first: 11 fail as expected at 10:24:44) and Changes 57307 show no established loop so far.

## Successful controls

|                      | LZ-301 (`luna/max`, same route as 293)                              | LZ-302 (`muse-spark`)                                                           |
| -------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Given                | A regression patch and measured symptoms                            | Root cause and runnable driver probe                                            |
| First useful failure | #23 `call_5cbdeb0c…`, 70 s after start                              | #36, minute 4                                                                   |
| Loop                 | "visible Tasks anchor" fails 5 times, reads, passes #95 after 4 min | Instruments after 3 tries; fixed 23:38:39                                       |
| Steering             | None needed                                                         | `msg_22594b6620013soBsTMeCPwRuz` 23:33:55, patch 23:34:53, probe green 23:35:05 |
| Result               | Accepted first turn, 60 min                                         | Accepted first turn, 26 min                                                     |

Both still reran Fallow. The common difference from 293 and 306 is **an executable failing example supplied up front**.
Task difficulty and route also differ, so this is association (J).

## Smaller repeats

| Pattern                                                  | Evidence                                                                                                              | Correction                                                                      |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Whole-repo `bun fmt` rewrites unrelated tracked Markdown | At most 22 hits over 7 attempts (some are the worker's own docs); 13 `git restore` calls (LZ-284, 287, 289, 300, 301) | Format Markdown when it lands on main                                           |
| Patch context mismatch                                   | 115 of 10,074 calls; recovered in the sequences read                                                                  | None; guidance exists                                                           |
| Reload aborts                                            | 31 calls; LZ-293's 470-line patch `06:10:10` resent as 188 + 252 lines                                                | Driver batches reloads                                                          |
| Catalog searches for the same 3 tools                    | 131 calls, ~150k tokens; a query for "ask architect" returned ~7k                                                     | Name `lz-report-progress` and `lz-fallow-audit` signatures in the worker packet |
| Missing skill `portless-dev-servers`                     | LZ-287, 293, 297                                                                                                      | Register it or drop the reference                                               |

## Signals worth using, and what they cannot do

| Signal                                                     | Would have fired                     | Also fires on healthy work               |
| ---------------------------------------------------------- | ------------------------------------ | ---------------------------------------- |
| Same check fails with the **same error text** across edits | LZ-293 06:14 (2nd–4th run) and 07:21 | LZ-301 (5), LZ-303 (8), LZ-290 (7)       |
| Calls since last edit                                      | LZ-293: 232 calls, 22.6M             | Next highest 134 (291), 123 (304)        |
| No commit long after focused tests pass                    | LZ-293 from 05:49                    | LZ-296 first commit at 198 min, accepted |
| Done-when items open at stop, no blocker                   | All LZ-306 turns but one             | Not measured elsewhere                   |
| File created in this attempt and later deleted             | LZ-293 06:42                         | LZ-289 (7), 303 (2)                      |

None separates failure from success alone, so none should stop work. Use them to choose _what to ask_ at a checkpoint.
The existing detector already covers the second. No new thresholds are proposed.

## Order of work

1. Prompt text: P3 finishing sentence, P4 Fallow sentence. Architect guidance: runnable check in every checkpoint; accept recorded retreats.
2. Small product fixes: retry reason, protected list, snapshot name, map omission, checkpoint as keyed entry.
3. P6 recipe for the external driver.

Compare the next similar attempts on: tokens after first green, steer-to-changed-result time, zero-edit turns, repeat-fetch
tokens. One task per route proves little; read two or three before keeping a change.

## Limits

Reasoning text is mostly encrypted; intent is inferred from calls and titles. Windows overlap research that may have had
value. Provider and Architect-thread attribution is absent. External processes were still running. No tests, builds or
production code were touched; scratch is in `/tmp/behav`. Only this file was written.
