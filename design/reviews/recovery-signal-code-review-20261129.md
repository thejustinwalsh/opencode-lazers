# Review: recovery signal and execution repair plan

Read-only review, 2026-11-29. Sources: main `c482c444a`; LZ-305 worktree `b3ad04f2` at `bb48ac1ce`; composition
`671d3c544`; `tasks.sqlite` and `opencode.db` opened read-only. No build, test suite, service, database row or
agent was touched. The only code executed was `observeFileTargets` on two literals and SQL/Python reads.
**M** measured, **S** read from source, **J** judgment.

## Verdict

Approve sections 1–4 with the revisions below. Revise section 5: LZ-305 must not land as composed.
The deterministic recurrence recommendation is **approved with five conditions** (see that section).

## Corrections to the plan's baseline

| Plan says                            | Actual                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bb48ac1ce` is the candidate         | Task and plan are **accepted**, not in repair (M). Newest branch tip is `671d3c544` = `aab1659f2` (composition) + `2d422ccc7`. `src/runner/integration-review/` is byte-identical to `bb48ac1ce`. Main's later cancel fixes `009a55020` and `c482c444a` are not in it. `git merge-tree main` reports no textual conflict |
| 30 shell outputs containing failures | 94 shell calls, all `status: completed`; 36 exited nonzero: **30 of 55** test commands plus 6 check/format commands (M, host metadata). Text matching finds fewer: an `Exit code:` line survives in 26 rows; the recorder truncated 20 outputs                                                                           |
| Five advice revisions                | **Seven**. 5–6 record four source defects and two failing consumer suites; 7 records the fence-0 effect defect and the user's "assess before repair". The plan does not carry these in                                                                                                                                   |
| `RecoveryBundleCollector`            | Class is `RecoveryBundles` (`src/runner/recovery-bundle.ts`)                                                                                                                                                                                                                                                             |
| Checkpoint consumption is recorded   | Only as a side effect of a response: `recordCheckpointResponse` inserts both rows. A worker that read the message and never answered looks unconsumed. 26 sent, 24 answered (M)                                                                                                                                          |
| Extract a delivery operation         | `host.steerWorker` already exists and is safer than the tool's own path (F5)                                                                                                                                                                                                                                             |

Composed but unrelated to review, and not mentioned in the plan: `assertManualStartActive`/`createManualStartPlan` in
`runtime.ts` and the rewritten `runtime-start-routes.test.ts` assertions. The "disposed follower Start" failure was
already a recorded baseline failure (`trajectory-corrections-integration-20261129.md`). The worker failed it 7 times
in a row on one exact command, with edits between every run, plus compound variants. That is the incident's clearest
missed signal, and it was out of task. Review or drop that change separately.

## Ranked findings

### F1 Critical. The structured exit already exists; the recorder drops it

`session.tool.success.data.metadata`, `execute.after` `result.metadata` and retained `state.metadata` are typed host
fields. Real value: `{"status":"completed","truncated":false,"exit":1}`. Present on all 94 LZ-305 shell calls and on
2,961 of 2,980 across 51 attempt sessions (M). `recordToolHook`, `nativeToolFact` and the retained-tool path in
`src/progress/recorder.ts` discard it. `nativeShellFact` is not the source: there are **zero** `kind='shell'` rows in
the database (M).

```ts
// payload addition in all three producers; merged by the existing tool:<session>:<call> key
shell: { command, workdir, exit?, status, truncated? }   // absent exit = unavailable, never success
```

- No text parsing is needed for outcome. Store the redacted command untruncated: `payload.detail` is capped at 200
  characters, so two long commands sharing a prefix would become one check.
- `mergeFactPayload` merges objects, so a later event lacking metadata cannot erase `exit`. Test both orders.
- `error`/`timeout`/`killed`/absent exit are their own outcomes, not failed checks.

### F2 Critical. File-change evidence is wrong today, and the plan does not know it

`patchPaths` (`src/progress/file-target.ts`) requires `lines.at(-1) === "*** End Patch"`. The host sends a trailing
newline, so every such patch is `coverage: "omitted", paths: []`. Reproduced directly; 138 of LZ-305's 156 patch
inputs end in a newline, and **1,009 of 1,322** recent patch rows project-wide are omitted (M). Two more exceed the 16 KB input limit.

`readTrajectoryTail` treats `paths: []` as an array, skips its content fallback, and classifies nothing. So
`out-of-scope-write` and the **protected-path** concern are mostly blind, while `lastEditSeq` still resets the
no-progress counters. Fix the parser first (strip trailing blank lines) and treat `coverage: "omitted"` as unknown paths.
Until then no rule can say what changed, and "file touch" is not even a correct touch. Add the host-shaped literal as
a test.

### F3 Critical. LZ-305's worktree effect has no owner

`createEffect` in `integration-review/worktree.ts` inserts `runner_effects` by SQL with `fence=0`, outside
`RuntimeJournal.effect`. `PlanStep.step` reconciles every `intended|uncertain` effect of the plan, and
`EffectReconciliation.reconcileEffectByKind` has no branch for `integration-review-worktree`, so a tick during native
creation calls `RuntimeJournal.uncertain` and `hold`, and cancels the plan's queued siblings
(`cancelRunnerQueue`). A failed creation stays `uncertain` and holds the plan. Advice 7 found this; the plan omits it.

### F4 Critical. LZ-305 strands reviews and cleanup

| State                                                    | Defect (S)                                                                                                                                                                                                                          |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reviewing` after reload                                 | Nothing reconciles it. Completion is awaited inside the tool call (`finishRound` → `waitForSession`). The report waits until someone calls `resume`; no Architect wake exists                                                       |
| `reconciling`                                            | Two writes; a crash between them has no exit. `actionsFor` has no case, `resume` throws, `reconcile` refuses                                                                                                                        |
| `staged`, `queued`, `starting`, `reviewing`, `uncertain` | Advertise `reject`; the machine forbids it. `failed`/`rejected` advertise `stage`, which returns the same record via `identity_key`                                                                                                 |
| **Any non-landed review with a worktree (new)**          | `landedReviewForWorktree` throws unless `landed`. Reject R1, restage, land R2: R1's worktree blocks the plan's cleanup permanently. `allowCancelled` is not passed, so a cancelled plan also cannot clean up                        |
| Retried `requestID` (new)                                | `hasRequest` is true after the first partial write, so a retry after a crash returns success without doing the work, and a different action under the same ID is accepted. `RunnerStore.command`/`priorCommand` already detect both |

Also confirmed from advice 5–6: attempt identity is not checked at landing; `allocateRound` moves `reviewedHead`, so
`validateFixCommit` rejects earlier fixes on a rerun-only round; `resume.reason` never reaches `reviewPrompt`.

### F5 High. Checkpoint authority, and the wrong delivery call

- `prepareCheckpoint`, `claimCheckpointDelivery` and `assertCheckpointTarget` each require an Architect owning the
  plan. A runtime request cannot pass. `HandoffActor.role "runtime"` and `DETECTOR_ACTOR` exist; admit them in these
  three methods as `recordConcern` does. Do not impersonate the plan owner.
- The tool calls `ctx.session.synthetic` without `resume: false`. An idle worker whose attempt row is still `running`
  can be started: an extra model turn that races verification. `host.steerWorker` sends `resume: false`,
  `delivery: "steer"`, and checks `lazersAttemptID`. Make its metadata and description parameters and use it from both
  the tool and the runtime. Takeover is the existing caller.
- Send the automatic request only to a busy worker. For idle, absent or archived workers use
  `VerificationReview.workerFinalMessage` and recorded facts.
- Claim-before-send already prevents a resend; keep it. A crash in between leaves `unknown`, which is honest. Resolve
  it by observing the message (F6), never by resending.
- The automatic text asks for an account only. LZ-293 was made worse by a steer that reversed a correct retreat.

### F6 High. Consumption must be observed, not inferred from a reply

The worker most likely to need recurrence detection is the one that ignores `lz-respond-recovery-checkpoint`. Use
`hostMessageByID` (already used by `OutcomeDelivery.outcomeObservation`) to see the synthetic message in the
transcript, and record it in the existing consumption table. Then `recordCheckpointResponse` must not fail on an
existing consumption row (today a plain `INSERT`), and the record must permit a runtime observer.
Presence in the transcript proves the model was given it, not that it acted.

### F7 High. A response does not wake Architect, and the obvious wake can be lost

- `registerRecoveryTools` has only the repository: no outbox, no wake. Writing the response and the notice in two
  steps loses the notice on reload.
- `RuntimeJournal.outcome` with a new status is **not** safe as is: `OutcomeDelivery.currentRows` and `replaceable` let
  any later outcome for the plan supersede it. `takeover-ready` has this exposure today.
- `openConcerns` drops a concern once dispositioned. If Architect chose `follow-up` and the worker then answers,
  the answer is invisible.

**Smallest reload-safe path: derive it.** In `RecoveryBundles.concernItems`, add the checkpoint delivery/response identity
to the item key, and keep a concern listed when a response is newer than its latest disposition. A new key raises a bundle
on the next tick; the tool calls `core.wake()` for speed. No new status, table or queue.

Required with it: today a new key re-sends every stale project item in full. Render only uncovered items in full and
name the rest. Architect contact pause still suppresses delivery; leave that as is.

### F8 High. The current notice states things that are false for live work

`recoveryBundleText` opens "nothing live is working on them" for running workers, and `ago(0)` prints "idle 1h" for
every `worker-concern`. Correct both when adding the brief, or the new facts contradict their own heading.

### F9 Medium. Failed shell commands are not failed tool calls

| Observation                                    | Class                 | Counts toward                     |
| ---------------------------------------------- | --------------------- | --------------------------------- |
| Tool `status: failed` (refused, invalid input) | tool-call failure     | existing `tool-failures-repeated` |
| Shell completed, `exit` = 0                    | check passed          | resolves that exact command       |
| Shell completed, `exit` ≠ 0                    | command failed        | that command's episode            |
| Timeout, killed, no exit                       | unavailable           | reported; neither pass nor fail   |
| Runtime `VERIFY`→`REPAIR`                      | declared check failed | existing `verifyFailures`         |

Nonzero is not always a defect: `grep`, `git diff --exit-code`. A one-off never opens an episode; only
recurrence of one command does. Do not classify setup versus product failure by regex: show the output and let
Architect judge. Where the output lists failing tests, quote them.

### F10 Medium. Progress is a changed check result

Progress for an episode is: that command passes; its reported failing set changes for the better; or the
improvement Architect named occurs. A patch, a read, a message, a passing unrelated command or a filtered `-t` pass
is not progress on it. A different failing set is **changed**, shown as such, not counted as resolved. Record it as a
fact beside the episode. Tool-call counts and tokens since the last patch remain separate, existing measures.

### F11 Medium. Streak length cannot justify takeover

Same exact command, nonzero, repeated with no pass between, 51 sessions with host data (M):

```text
accepted  0:4 1:12 2:7 3:3 4:2 5:3 7:2 8:1      failed  0:2 1:4 2:3 3:1 4:1      cancelled 0:1 1:1 3:1 14:1
```

Requiring an identical `(fail)` set with a patch between runs barely separates them: accepted 4+ is 7 of 34, failed
4+ is 1 of 11. LZ-293 reaches 13, but accepted work reaches 8. So a streak may open an episode and request an account
(`steer`), never recommend takeover. Choose the opening count with `scripts/replay-concerns.ts`, as
`DETECTOR_THRESHOLDS` already does, and state the replay result. This is the one number the plan needs; it is a
notification point, not a limit. Replay needs host exits: older journal rows do not hold them.

### F12 Medium. Existing brief sources the plan does not name

`TakeoverExecution.taskFacts` (failing checks with output, concerns, attempts, tokens) and `workspaceFacts` (commits,
uncommitted paths) are private. Extract `taskFacts` as a read function for both brief and takeover. Do not reuse
`workspaceFacts` for a brief: it writes a Git ref. `recovery_control_events` already orders concern, checkpoint,
consumption and response per attempt and has **no reader**; it is the correction history. Page it.

## Recurrence recommendation: approved, with conditions

```text
episode  = (task, exact command, workdir)          open on recurrence, survives edits/reads/messages
correct  = checkpoint.requestedBy.role=architect, carrying the check to improve
consumed = message observed in the worker transcript at sequence S
recur    = that command fails after S, with no pass or named improvement after S
=> one new concern version, action=takeover, citing both failures and the correction
```

1. **Consumed** means observed (F6). Delivery, `unknown` delivery and runtime status requests never count.
2. **Fails after S** must be a new run that started after consumption. A run already in flight does not count.
3. **At least one change was attempted** after S, or the worker ended its turn. An immediate baseline rerun is not a
   failed correction. A patch here is proof of an attempt only, not of progress (F2 must be fixed first).
4. It is a **recommendation**. No cancel, pause, held slot, refused command or timer. Architect may continue with a
   reason; that disposition is respected until a new failure after it.
5. Derive everything from existing rows. Reuse `concernIDFor` scoping, but task-wide so a new attempt keeps the
   history. No lifecycle state is needed. Do not store an episode table or a fingerprint.

Add one optional field to `RecoveryCheckpointInput`: `improvementCheck` (a command). Without it, use the episode's
command. Existing 26 checkpoints have none, and remain history, not failed corrections. Second correction: a
materially different Architect correction starts a new consumed point in the same episode and is listed with the first.
"Materially different" is Architect's statement; never compare text.

`evaluate` reads only `running` plans and skips takeover attempts. Keep both. It is synchronous; do the host read in
the async `reconcile` step and have rules read the stored consumption.

## LZ-305: smallest consolidation

Measured: 3,406 source lines; execution 855, store 706, worktree 308 = 1,869 (S). Keep the domain: staging,
participants, report contract, landing gate, installer. Replace the runner. `TakeoverExecution` is the in-repo template:
`advance()` from every tick, joinable, reload-safe.

| Duplicated operation                                                                | Existing API                                                                                       | Decision                                                                                                                                                |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createEffect`, `markEffect`, `effectForReview`, `nextGeneration`, `completeEffect` | `RuntimeJournal.effect/receipt/uncertain/supersedeEffect`                                          | Replace. Pattern: `PlanFinish` `graph-worktree`                                                                                                         |
| `observeWorkspace`, `reconcilePreviousWorktree`                                     | `EffectReconciliation.reconcileWorktreeEffect` via `WORKTREE_EFFECT_KINDS`                         | Replace. **Difference:** `mayRunAgain` requires a `running` plan; plan-scope reviews run on `accepted`. If nothing exists, supersede and recreate       |
| `hasRequest`, `requestSeen`, `stage-reused`                                         | `RunnerStore.command` / `priorCommand`                                                             | Replace; adds conflict detection                                                                                                                        |
| `runner_integration_review_history`, `appendHistory`                                | `RunnerStore.record` + plan event reads                                                            | Replace; never installed in the live DB (M), so no history is lost                                                                                      |
| `ensureCapacity`, `releaseCapacity`, unabortable wait                               | `ensureNativeQueued`, `bindNativeChild`; release by `nativeChildLifecycle`                         | Replace. **Difference:** needs a non-blocking admit; extract the body of `waitForAdmission`'s loop. `wakeOnCapacityChange` already wakes the tick       |
| `waitForSession`, `finishRound`, `resume` collection                                | tick observation of the recorded session and turn                                                  | Replace                                                                                                                                                 |
| `extractIntegrationReviewReport` (JSON scraped from prose)                          | A typed tool call, as `lz-respond-recovery-checkpoint`; authorize by call session = review session | Replace                                                                                                                                                 |
| `claimPrompt`, `promptState`, `uncertain`                                           | Recorded native session/prompt IDs; `runPromptAgain` documents that the host admits an ID once     | Replace: observe by ID, reissue if absent and idle                                                                                                      |
| `createIntegrationReview` / `promptIntegrationReview`                               | `createNativeRunnerSession` (the candidate's good extraction)                                      | Keep thin. **Difference:** metadata identity, and fresh Auditor route                                                                                   |
| `WorkerPreparation`, `runner_attempts`                                              | none                                                                                               | **Keep separate.** Both are task-owned: a review attempt would replace the accepted latest attempt and bind a task scope                                |
| Recovery/handoff store                                                              | none                                                                                               | **Keep separate.** Keyed by attempt and worker. Reuse its append/ownership conventions, not its tables                                                  |
| Direct `subagent` Auditor                                                           | `admitNativeChild`                                                                                 | **Cannot replace it.** Architect children are capacity-exempt by user decision, while managed reviews count (advice 1–2)                                |
| `landedReviewForWorktree`                                                           | ordinary cleanup                                                                                   | Permit any settled review (landed, rejected, superseded, cancelled plan) whose session is quiescent; contained-head checks still protect unlanded fixes |

States, all with an exit:

```text
staged -> running -> reported -> landed
             |  ^       |
             v  |       v
           stopped   rejected      stopped|reported|rejected -> running (same session if usable)
                                   any unlanded -> superseded (candidate changed, plan cancelled)
```

`queued`/`starting`/`uncertain`/`interrupted`/`repair-needed`/`failed`/`accepted`/`reconciling` become facts or go away.
Capacity wait is the admission row's state. An incomplete report is `reported` with reasons listed.

**Landing.** The `integrated` command is the Architect's final judgment and already records a reason, so separate
`finalize`/`reconcile` states add two writes and one dead end. The exact-head match
(`accepted_target_head = targetHead` in `integrationReviewIdentityIn`) is a fingerprint hold: any sibling landing
invalidates it. Replace it with facts read in the landing transaction:

```text
report complete, no open finding                      (review)
review participants' attempt IDs = landing attempt IDs (advice 5: A reviewed, B landed must reject)
reviewed baseline is ancestor-or-equal of managed `before`
finalCommit is ancestor of target head                 (Git; unrelated movement passes, recorded with the reason)
```

Also drop `identity_key` (`fingerprint`) and repeated record equality in `completeAcceptedReview`; validate the
report once at submission. Task wording requires explicit reconciliation with recorded reasoning; the `integrated`
reason satisfies it. If the user wants a separate command, keep the command without the state.

**Two contract points need a decision in code, not more machinery:**

1. `verifyReviewCandidate` requires the artifact to be on `targetBranch` already. On trunk that means unreviewed code lands
   before review, opposite to the release plan's diagram. Stage an explicit candidate commit and prove participants
   with `proofForArtifact(..., target: candidate)`.
2. Keep `fixes` cumulative: validate fixes against the original staged head, not the round's moving `reviewedHead`.

Remove caps that came with the contract (`max(100)` participants, `max(500)` findings, `max(200)` fixes), the rule that
a fix's `paths` equal `diff-tree` output, and the rule demanding a fix for every finding. A wrong path list is not a failed review.

**Two suites fail on 305 alone** (advice 6): `real-writers.test.ts`, `live-shape.test.ts`. Fix the schema setup in the
fixture; do not add a production fallback for a missing table.

Keep: registered Auditor, pinned/fresh routes, pre-core installer, gate on all landing routes,
`integrationArtifact` in `prerequisite-proof.ts`, location retirement before removal (advice 3).
Deliver `reason` in the round's prompt. I did not measure the resulting size and set no line target.

## Other plan edits

- Section 2 "new struggle episode" → "new concern version whose action is `steer` or `takeover` on a busy worker".
  Otherwise `interruptions-repeated` (advice: acknowledge) would also message the worker.
- Request the account **once per concern**, from `record()`; escalated versions reuse it. Idempotency key
  `detector-account:<concernID>` fits the existing `requestID` uniqueness. A model step is spent on the reply inside the
  live turn; no extra invocation is created.
- Section 3: usage is cumulative and includes cached input (111M for LZ-305). Print the breakdown available in step
  rows or say it is unavailable. No dollar inference.
- Section 4: do not add a takeover trigger to `verifyTakeoverTokens` or `tokens`; `token-spend-high` already
  recommends takeover from size alone, and `verify-rounds-repeated` switches steer to takeover on size after one failed
  round. Both conflict with the plan's "never from token count". Make both `steer`.
- `worker-concerns.md` still says "Steer a fresh loop once"; update it in the commit that adds the rule.
- Rollout: restart cancels open forms (`location shutdown`, R3 of the eight-hour review). Re-read forms afterward.
  This is an operator step, not a gate.

## Implementation order

1. **Evidence.** Fix `patchPaths`; record `shell` facts in the three producers. Tests: trailing newline; exit 1 with status
   succeeded; missing exit; hook/native/retained in any order; duplicate call.
2. **Facts.** `trajectory-facts.ts`: per-command failure history by indexed attempt range; pass resolves; edits do not.
   Use a redacted LZ-305 sequence. Replay for the opening count.
3. **Delivery.** Parameterize `steerWorker`; runtime role in the three checkpoint methods; observed consumption.
   Tests: idle worker is not resumed; reload after claim; plan owner changes between prepare and send.
4. **Wake and brief.** Response in the item key; late response after a disposition; correct heading and idle age;
   `taskFacts` extraction; `recovery_control_events` reader. Test that a later plan outcome cannot suppress it.
5. **Recurrence.** `improvementCheck`, the five conditions, runbook edits. Tests for each condition, including
   in-flight run, improved set, silent worker, new attempt.
6. **LZ-305.** On its retained branch, merge current main (never rebase): split out the manual-start change, then
   effects/ownership, states and tick, typed report, landing facts, cleanup, the two suites. Preserve original commits.
7. **Activate once**, probe, then reconcile LZ-320, the optional-plan pause, Changes.

1–5 do not depend on 6 and should land first: they carry the incident's actual repair. Steps 1 and 2 also improve every current worker.

## Limits

I did not run the candidate's tests, reproduce the F3 race, or review its tests, inspection/trajectory views or
upgrade installer line by line. F3 and F4 are source paths, F3 independently matches advice 7. The streak data covers only the 51 of 311
attempt sessions still holding host tool parts, so it is biased to recent work. LZ-320's live state was not resolved.
