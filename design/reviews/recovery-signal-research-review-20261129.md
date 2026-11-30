# Research review: recovery signal repair plan (2026-11-29)

Plan: `design/recovery-signal-repair-plan-20261129.md`. Code read at `c482c444a`. Read-only: no product code, DB or
activation change. Live numbers are aggregates from `tasks.sqlite` opened `mode=ro`. Not reviewed: §5 (LZ-305
consolidation), and the plan's LZ-305 counts (55 test commands / 30 failures), which I did not recount.

Labels: **[R]** research finding, **[D]** product decision, **[I]** inference, **[U]** unproven.

## Verdict

The direction holds. As written, three of its four mechanisms would not work on the current code (C1-C4), and the
60-minute notice would misinform and repeat (C5-C6). All fixes stay inside existing tables and paths.

| Question                                                                   | Answer                                                                                                                                             |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| One consumed failed correction, recurrence, then Architect **assessment**? | Justified as a trigger to look **[D]**, supported in direction by [R] 1-4. N=1 is **[U]**: no source tests it.                                     |
| ... then **takeover**?                                                     | Not automatic. Takeover helps a weak model, can fail on a hard task, and is wrong for a broken environment. Name the cause first **[I, from R3]**. |
| Is 60 minutes an optimum?                                                  | No. **[D]** the user's chosen first check. Locally it lands near the 65th percentile of landed tasks.                                              |
| Is a worker self-review evidence?                                          | It is an account. It must not resolve an episode or count as progress **[R5, R6]**.                                                                |
| Best progress measure?                                                     | Change in check outcomes, regressions included; never edits alone **[R2, R7, R8]**.                                                                |

## Local base rates

Worker time per task, replaying `readTrajectoryFacts`' start/resume-to-stop pairing over 254 tasks:

|                                             | under 60m | 60m or more |
| ------------------------------------------- | --------: | ----------: |
| landed (accepted/incorporated in some plan) |       147 |          80 |
| only failed/cancelled                       |         9 |          15 |
| other                                       |         1 |           2 |

Landed: p50 34m, p75 85m, p90 198m. About **82% (80/97) of 60-minute notices would have been for tasks that landed**.
So the notice is an inspection, never an alarm. Limits: waits and downtime count as work (H2); "landed" includes
Architect rescues; no causal claim.

Checkpoints: 26 sent, 26 admitted, **24 answered**; median reply about 1.5 min, 19 of 24 within 5 min, slowest 18 min.
Takeovers: 8. Dispositions: 32 follow-up, 12 acknowledge. Nearly every checkpointed task later landed, but Architects
chose whom to checkpoint, so this estimates neither benefit nor harm.

## Critical findings

**C1. Shell exit status arrives at the recorder and is dropped.** Pinned OpenCode's shell tool returns
`metadata {status, exit, signal, timeout, killed, truncated, shellID}`, and `session.tool.success` carries
`metadata`. `nativeToolFact` (`src/progress/recorder.ts:1140`) never copies it, and `recordToolHook` keeps only visible
text. The `kind:"shell"` path that stores `exit` (`nativeShellFact`, :1369) has **zero rows** in the live journal, so it
is not the producer to extend.

```ts
// nativeToolFact, session.tool.success|failed: allow-list, host-owned fields only
const m = object(data.metadata)
if (m) payload.command = { status, exit, signal, timeout, killed, shellID } // present keys only
```

- Apply to the retained-message producer (`recorder.ts:2950`) too, if that message carries it; both merge on `tool:${session}:${callID}`.
- `status:"running"` is a backgrounded command with **no outcome yet**. Its result comes later; never read it as a pass.
- `execution.status:"not-executed"` is on nearly every shell row, including successes. It is the host's `executed` flag, not command failure.
- Shell inside CodeMode `execute` (1,405 of the newest 60k rows) and masked exits (`test | tail`) stay unknown. Say so; do not infer.
- `detail` is a 200-character redacted label. Do not use it as check identity: take the redacted full command from the call event's `input`.
- Old rows lack metadata. The host's `Exit code: N` notice in stored text is usable for replay only.

**C2. A recurrence after steering is silenced by the detector.** `RecoveryDetector.record` returns nothing for an
existing concern unless magnitude reaches `max(2, 2x previous)` (`grown`) or an Architect follow-up is due. The same
failing check once more does not double. §4 cannot fire. A consumed correction followed by recurrence needs its own
version cause, independent of `grown`.

**C3. "Consumed" is recorded only when the worker replies.** `recordCheckpointResponse` writes consumption and
response in one transaction; nothing else writes consumption. A worker that reads the correction, ignores the reply tool
and loops is never "consumed", so the worst case never escalates. Observe consumption from native order: a completed
assistant step after the synthetic `messageID`. `precedesInSession` is the host read; `observeReminderAdmission` is the
event pattern to copy. Keep admitted / seen / answered separate. Never inspected stays "unknown".

**C4. "Without the specified improvement" is not evaluable.** `RecoveryCheckpointInput` has only optional free-text
`guidance`. Nothing identifies a status request versus a correction, or the distinguishing check, so "health checks
never consume corrective credit" cannot be enforced either. Add to the JSON payload (no migration):

```ts
intent: z.enum(["status", "correction"]).optional() // absent on old rows: unclassified, never counted
checkKey: text.optional() // default: the concern's own check
```

Include both in `prepareCheckpoint`'s replay comparison. A correction without `checkKey` still sends (no gate).

**C5. The notice text is false for a live worker.** `recoveryBundleText` says items "have waited at least 2h ... and
nothing live is working on them". Concern items have `ageMs: 0`, and `ago(0)` prints `1h`, so a running worker reads
"idle 1h". Fix before adding any brief. Give running-worker items their own heading and worker time.

**C6. A health check stored as an ordinary open concern is neither once nor quiet.**

- `RecoveryBundles.reconcile` drops coverage after `RECOVERY_REPRAISE_MS` (6h): an unanswered notice is raised again.
- A new key re-sends the **whole backlog** in a replacement bundle.
- `openConcerns` also feeds the Tasks row (`schedule/refresh.ts:636`), worker pane (`trajectory/summary.ts`,
  `read.ts`) and `TakeoverExecution.taskFacts`. About a third of landed tasks would look like they are struggling.

Use a `health-check` concern row (the checkpoint needs a binding) whose version 1 is excluded from `openConcerns`, plus
one outbox row with a deterministic id and `INSERT OR IGNORE`. Version 2+, from an Architect follow-up, is ordinary.
`OutcomeDelivery` keeps one queued row per plan when coalescing and can supersede older ones: the health row must survive.

## High findings

**H1. Runtime cannot call the checkpoint path, and failure is contagious.** `prepareCheckpoint`, `claim`, `assert`
require the plan's Architect. They also require attempt state `running`, while the detector evaluates `preparing` and
`verifying`. A throw inside `evaluate` is caught **with** `reconcile`, so one bad worker suppresses every bundle that
tick. Admit the existing runtime actor (as `recordConcern` does), run delivery in its own async step after `evaluate`
(which is synchronous), and contain failures per task. Retry `prepared` after reload; never resend `unknown`.

**H2. "Worker execution" is not what `attemptMs` measures.** It includes permission/form waits (372
`WORKER_APPROVAL_WAIT` events), background waits and app downtime, is per plan (a new plan starts at zero), and stops an
open interval while verifying. Subtract recorded approval waits where both ends exist; otherwise report the limit. State
the scope: cumulative per task, one notice. The 5-minute cadence means delivery at 60-65m. At activation, tasks already
past 60m all fire once: expected, not a defect.

**H3. Idle workers must not be woken by a health check.** Takeover uses `host.steerWorker` with `resume:false` and first
checks `session.busy`. The checkpoint tool calls `session.synthetic` without `resume:false`. Share one operation,
generalized from `steerWorker`; runtime status requests go only to a busy session.

**H4. "Notify once" conflicts with "deliver the response".** Suggested reading **[I]**: for a **struggle**, notify at
once and send the account when it arrives. For the **60-minute** check, send one notice at the reply or the next
reconciliation, whichever is first. A later reply is attached to the focused read without another wake. Confirm this
wording with the user; the literal alternative is to notify at the boundary and never wake for the reply.

**H5. Existing rules contradict §4.** `verify-rounds-repeated` (75M+), `token-spend-high`, `spend-without-file-change`
and `repair-cycles-repeated` recommend takeover with no prior correction, some on size. Plan says never from token count.
Reword to assessment, remove the superseded advice in the same change, and keep the user-set spend ceiling.

**H6. Test-first work looks like a failure loop.** Repeated red tests and edits are normal. A fixed repeat count would
be a made-up limit. Record recurrence as fact; choose the notification rule by extending `scripts/replay-concerns.ts`
and reading the landed tasks it flags, as the current constants were chosen.

## Progress, measured

Key = declared task check when the command matches it, else exact redacted command plus working directory. Never
resolve a broad check from a narrower one. `taskFacts` already keeps "failing until the same check passes"; reuse that.

| Observation, same check                                        | Reading                                               |
| -------------------------------------------------------------- | ----------------------------------------------------- |
| fail to pass                                                   | resolved for that check                               |
| failing identifiers strictly shrink, none newly broken         | progress                                              |
| different failure, same count                                  | moved: report, neither progress nor recurrence        |
| same failing identifiers after a relevant edit                 | recurrence                                            |
| pass to fail                                                   | regression; show the last good commit/edit            |
| exit 126/127, missing dependency, timeout, killed, unavailable | environment/unknown; not a product failure            |
| unrelated pass, edit, new message, worker reply                | no effect on the episode                              |
| research/design task with no checks                            | no check-based claim; use account, commits, artifacts |

Identifiers only where output gives them; otherwise compare check and outcome and say so. Order by call start versus
correction seen, not row `seq`: a check begun before the correction may finish after it. A recurrence counts after the
correction is seen **and** a relevant change or a new run of that check follows.

## What the notification must carry

Order is by decision value. Omit absent fields.

1. Why now: `health check at 60m, no failure rule matched` or the episode's check, first seen, recurrences.
2. Remaining outcome, and the plan/task/attempt identity.
3. Check ledger: command, last outcome, trend, last good point, short failing output tail, retrieval pointer.
4. Progress since the last correction, and since the last pass. Uncommitted work and commits in the workspace.
5. Each correction: diagnosis, requested change, distinguishing check, admitted/seen/answered, **result since**.
6. Worker account, labelled as the worker's, beside contradicting measurements.
7. Cause candidates with evidence: environment, unclear spec, wrong approach, capability. Runtime does not choose.
8. Worker time, route, measured tokens, with limits. No cumulative cached tokens as cost.
9. Actions available now, and that the worker is still running.

## Evidence table

All sources were opened. Applications in the last column are this review's inference.

| #   | Claim                                                                                                                                                                                                    | Source                                                                                                                                                                                                                      | Limitation                                                                                                                                | LAZERS symbol                         | Application                                                                         |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------- |
| 1   | Orchestrator asks satisfied / looping / progressing; the counter (threshold <=2 in experiments) triggers reflection and a revised plan; "persistent-inefficient-actions" is its most common logged error | [Magentic-One](https://arxiv.org/html/2411.04468v1), orchestrator section and error analysis                                                                                                                                | Generalist tasks; the counter itself is not ablated in the text read                                                                      | `evaluateRules`, `recoveryBundleText` | Separate loop, progress, next instruction. Do not copy 2                            |
| 1b  | AutoGen code decrements stalls on progress, does not zero them                                                                                                                                           | [orchestrator source](https://raw.githubusercontent.com/microsoft/autogen/main/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py), "Check for stalling" | LLM-judged; moving `main`                                                                                                                 | `record`                              | A touch or message must not erase an episode                                        |
| 1c  | Review request carries plan, progress ledger and stalled flag; limits are configuration                                                                                                                  | [Agent Framework Magentic](https://learn.microsoft.com/en-us/agent-framework/workflows/orchestrations/magentic)                                                                                                             | Docs only; source repo URL returned 404                                                                                                   | bundle item                           | Send why + ledger together                                                          |
| 2   | Success odds after failed edits drop 90.5% to 57.2% after one; recoveries average 2.2 failures, unsuccessful ones 5.59; failed runs run longer                                                           | [SWE-agent](https://arxiv.org/pdf/2405.15793), §5 and B.3.3                                                                                                                                                                 | Lint-failed edits, GPT-4 Turbo, observational. Not test failures                                                                          | `trailingToolFailures`                | Supports early attention, not N=1                                                   |
| 2b  | Fresh context with the interrupted diff offered: 66.6% to 71.8%; cold restart 66.8%; mid-run prompt feedback (SWE-PRM) **reduced** the stronger agent by 3.2pp and raised the weaker by 4.2pp            | [Fail-Fast, Restart-Smart](https://arxiv.org/pdf/2608.03222), abstract, §4.2                                                                                                                                                | Preprint; SWE-bench Verified, mini-swe-agent; trained monitor; **same-policy** restart, not a stronger model; +43.8% tokens at that point | `TakeoverExecution`                   | Preserve work, change context; do not repeat steering. Nearest support for takeover |
| 3   | Beyond difficulty and model, trajectory predictors add ~0; alarms miss the runs a retry can fix; escalation gain is mostly the extra attempt; cause decides the action                                   | [Hard Issue, Weak Model, or Bad Run?](https://arxiv.org/pdf/2611.08285), RQ1-3, Discussion                                                                                                                                  | Short paper; one benchmark/scaffold; partly older models                                                                                  | `recommend`, `concernAdvice`          | Cause before action; judge alarms by outcome                                        |
| 4   | Intervene only if failure rate p > d/(r+d); 0 to -26pp on high-success tasks; richer feedback is not monotonically better                                                                                | [Intervention Paradox](https://arxiv.org/html/2602.03338), §§3-5, 8                                                                                                                                                         | QA/household tasks, small critic, simple interventions                                                                                    | 60-minute check                       | High landing rate argues for a brief, optional, non-directive request               |
| 5   | Self-correction without external feedback struggles and can degrade                                                                                                                                      | [Huang et al.](https://arxiv.org/html/2310.01798v2)                                                                                                                                                                         | Reasoning tasks, older models                                                                                                             | checkpoint response                   | Account is not proof                                                                |
| 5b  | Self-repair gains are modest after cost; human feedback gave 1.58x; GPT-4 feedback inaccurate 32/80 vs 7/80                                                                                              | [Olausson et al.](https://arxiv.org/pdf/2306.09896), §4                                                                                                                                                                     | Small human study, short programs, older models                                                                                           | Architect steering                    | Stronger, evidence-based diagnosis is worth more than "try again"                   |
| 6   | Agents praise their own work; separate evaluator easier to tune                                                                                                                                          | [Anthropic harness design](https://www.anthropic.com/engineering/harness-design-long-running-apps), self-evaluation passage                                                                                                 | Vendor experience report                                                                                                                  | account vs facts                      | Show both side by side                                                              |
| 6b  | Need environment "ground truth" each step; progress file, git log and feature list for new contexts                                                                                                      | [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents); [long-running harnesses](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents)                   | Vendor guidance, no controlled result                                                                                                     | brief fields                          | Remaining outcome + checks + commits                                                |
| 7   | 60-69% of capable-model failures (SWE-Agent/OpenHands) edited the right functions; some reach a correct patch then overwrite it                                                                          | [Coherence Collapse](https://arxiv.org/pdf/2603.24631), abstract, §4                                                                                                                                                        | Reference-patch analysis; bit-identical loss in 5 cases; +3.0pp, p=0.08 for the consensus variant                                         | `readTrajectoryTail.lastEditSeq`      | Edits are not progress; track pass to fail                                          |
| 8   | Length/failure link **reverses** with task controlled (resolved 44.0 vs 39.6 steps); context before edit and validation effort distinguish success                                                       | [Beyond Resolution Rates](https://arxiv.org/pdf/2604.02547), §4.2                                                                                                                                                           | Observational; benchmark                                                                                                                  | `tokens`, `attemptMs`                 | Time is a reason to look only                                                       |
| 8b  | Failed trajectories 12.6-82.5% longer (pooled)                                                                                                                                                           | [Majgaonkar et al.](https://arxiv.org/html/2511.00197v1), Finding 4; range as quoted in #8                                                                                                                                  | Confounded per #8                                                                                                                         | same                                  | Never cite alone                                                                    |
| 9   | Heartbeats: "How do you know you are making progress?"; liveness, progress payload and retries are separate; non-retryable errors are typed                                                              | [Temporal failure detection](https://docs.temporal.io/encyclopedia/detecting-activity-failures), "Which Activities should Heartbeat?"; [retry policies](https://docs.temporal.io/encyclopedia/retry-policies)               | Assumes retryable deterministic orchestration; steering an LLM is not idempotent                                                          | checkpoint delivery, `runner_outbox`  | Keep claim-once/unknown; payload supports takeover; no new timeout                  |
| 10  | OpenHands nudges once per error streak, keyed by event id; a user message resets its window; the nudge quotes the error                                                                                  | [stuck_detector.py](https://raw.githubusercontent.com/OpenHands/software-agent-sdk/main/openhands-sdk/openhands/sdk/conversation/stuck_detector.py), `get_action_error_nudge`, `_events_since_last_user_message`            | Implementation, no efficacy data; moving `main`                                                                                           | `concernIDFor`, `record`              | Copy once-per-episode; **do not** copy reset on message                             |
| 11  | When agents failed, the fix was a missing capability, "almost never try harder"                                                                                                                          | [OpenAI harness engineering](https://openai.com/index/harness-engineering/)                                                                                                                                                 | Vendor report; single six-hour runs also reported normal                                                                                  | cause candidates                      | Environment first; supports letting long work run                                   |
| 12  | Early uncertainty is weak (no signal above 0.60 AUROC at 50%); final-step confidence is better                                                                                                           | [Last Step Matters](https://arxiv.org/pdf/2608.29685), abstract                                                                                                                                                             | Deep-research agents, uncertainty signals only                                                                                            | self-review                           | Do not ask for or use a confidence score                                            |

SWE-rebench ([paper](https://arxiv.org/pdf/2505.20411)) supports run-to-run variance and typed environment errors. I
found no recovery-policy evidence in it, so nothing here relies on it.

## Reuse, without a second runner

```
recorder (metadata) -> runner_progress -> trajectory-facts -> evaluateRules
        -> recordConcern(check-keyed) -> runtime-allowed prepare/claim -> shared steer op
        -> worker account (existing response row)
        -> brief assembled at send -> runner_outbox -> OutcomeDelivery -> Architect
        -> existing steer | disposition | TakeoverExecution
```

- Episode = a concern: `concernIDFor(attemptID, "check-recurring:" + checkKey)`. Across attempts, follow the existing task-wide lookup with `checkKey` in it: today it keys on `ruleID` only and would merge two checks.
- Correction outcome is **derived** from progress rows after the correction was seen. No new workflow state, so no `lifecycleMachines` change. Request delivery keeps its own records.
- `TakeoverFacts.failingChecks` reads runtime receipts only. Feed both it and the brief from one shared check-ledger reader, or worker-run failures vanish at takeover.
- Assemble the brief when delivering, from indexed rows; store the episode, not a copied summary.
- Resolve when the check passes: withdraw its pending notice; do not send a second one.

## Plan corrections

| §        | Change                                                                                                                                                    |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Baseline | Add C2, C3, C5. Note that `kind:"shell"` has no live rows; producer is `nativeToolFact` metadata                                                          |
| 1        | Name fields and unknown cases (C1); check key, transition table, regression, TDD caveat (H6)                                                              |
| 2        | "60 minutes cumulative per task; user's choice; first reconciliation after it; waits excluded where recorded" (H2)                                        |
| 2        | Runtime actor, busy-only, isolated async step, `prepared` retry (H1, H3); separate health identity and outbox row (C6); settle H4                         |
| 2        | Status text: ask for facts in a few lines, then continue; no diagnosis, no "you may be stuck", no confidence                                              |
| 3        | Fix header and age first (C5); use the nine-field order; show measured result beside worker account                                                       |
| 4        | Replace "consumes a correction" with seen/answered definition (C3); `intent` + `checkKey` (C4); recurrence bypasses `grown` (C2)                          |
| 4        | "Takeover recommendation" becomes "**takeover assessment**: cause candidates + failed correction history"; a new diagnosis may justify another correction |
| 4        | Remove contradictory advice (H5) and edit `src/guidance/worker-concerns.md` to match                                                                      |

Do not add: learned predictor, confidence score, LLM log classifier, automatic stop/restart, stall counter, or the 2/3/4
repeat budgets and timeouts in these sources.

## Checks

1. Host event `metadata.exit=1` with `status=succeeded` is one failed check; hook, native and recovery duplicates give one row.
2. Background `running`, missing exit, signal, timeout, 127 are not passes or product failures. CodeMode/pipe masks read unknown.
3. fail, edit, read, fail is one episode; unrelated or narrower pass does not close it; own pass does; pass to fail reopens as regression.
4. TDD fixture (red, edit, green) raises no correction. Strictly smaller failing set is progress.
5. Correction **seen but unanswered**, same failure: exactly one assessment, with magnitude unchanged (C2 + C3).
6. A check started before the correction was seen does not count. Status-only checkpoint plus recurrence does not consume credit.
7. Two failing checks, one fixed: the second stays open. Repair on a new attempt keeps one episode.
8. 59m/60m boundary: queue and recorded approval wait excluded; two attempts accumulate; restart, tick and **+6h unanswered** still one notice.
9. Health row: absent from Tasks "struggling", worker pane, takeover concerns; survives coalescing with a newer plan outcome; whole backlog not re-sent.
10. Running item never prints "idle", "2h" or "nothing live".
11. Checkpoint throw for one task (verifying, idle, replaced, no worker agent): other tasks' concerns and bundles still delivered. Idle worker not woken.
12. Crash at `prepared` sends once later; crash after claim stays unknown and is not resent; Architect still gets facts.
13. Paused Architect contact: no loss, one notice after release. Settled task: no late steering.
14. `scripts/replay-concerns.ts`: report fires on landed and unlanded tasks **with and without** the new rules; a person reads each landed fire before shipping.
15. After release, per notice record action, episode outcome, disruption (a passing check lost after steering). These are descriptive until compared with similar untouched work; do not claim savings.

## Unproven

N=1 as best; 60m as best; that LAZERS workers behave like either the strong or weak model in [R2b]; that Architect takeover
(stronger model, same workspace) beats one more good correction; that a self-review request is neutral for long tasks.
Items 14-15 are the cheapest way to learn. Background-command outcome capture and reducer output identifiers need a
pinned-host check before implementation.
