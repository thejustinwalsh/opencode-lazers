# Liveness and simplicity review

- **Reviewer:** the registered `auditor` agent, `anthropic/claude-opus-5-5`, run as a direct Architect review. No runtime task or attempt was involved.
- **Commit reviewed:** `642384d7ceae618ff65affcd93ba8d25499930d1` (`main`). I rechecked it before finalizing pass 2 and it had not moved. Every source anchor below was rechecked against it.
- **Scope:** read-only. I changed no product code, prompts, settings, workflow data, sessions or worktrees. Files written, all in this directory:
  - this report
  - `probe-native-slot-leak.probe.ts`, with its output in `probe-native-slot-leak.txt`
  - `probe-hold-families.txt`
- **In-flight work not treated as landed:**
  - the `scheduling-controls-bootstrap` candidate (`56da`/`07def`), whose owner is correcting effect identity for repeated scope instructions and recovery from delivery holds
  - LZ-296 attempt `bd3eec2b`
- **Pass 2** revises P1-1, P1-3 (now P2-5), P1-5 (now P2-6), the P0 recommendation and the Fallow note, as the Architect asked. It also adds the coverage addendum.

Labels used below:

- **Reproduced:** a probe showed the defect.
- **Source-derived:** I traced it through current code but did not run it.
- **Design risk:** the behavior follows a stated contract, but it costs more or is more confusing than it needs to be.
- **Unresolved source fact:** a host behavior I could not establish from the pinned types or code. It is not a question for the user and not a new gate.

## Overall judgment

The shared lifecycle machines give every state an exit in the graph, and `lifecycle-dead-ends.test.ts` checks that well. Forward progress mostly breaks elsewhere, in four patterns:

1. **Plan-wide control for one task's problem.** A problem that belongs to one attempt, effect or task blocks the whole plan, freezes its step or refuses its commands.
2. **Advertised fixes that are refused.** A hold advertises actions chosen by regex on its reason text. The command code applies different checks and refuses them, and some real exits are never advertised.
3. **Exact-match dependencies.** A few checks compare exact metadata or prose.
4. **Admission bookkeeping with no release path.** One case was reproduced.

The safest fixes narrow each check to what it actually protects and correct which actions are advertised. Where a fix would rely on host behavior I could not establish, that is marked below.

## Ranked findings

### P0-1: a native helper's capacity slot leaks for good after a reload (reproduced)

**What happens:**

```
Architect calls the subagent tool
  -> roles.ts:247-266 (execute.before): ensureNativeQueued + waitForNative, so the row is 'admitted'
  -> the service reloads or the process dies before execute.after runs, and no child is bound
  -> the row stays: kind='native', state='admitted', session_id NULL, process_id = the dead pid
After restart:
  settle() (delegated-agent-capacity.ts:549-553)
      = releaseDeadNativeOwners   (:168-186, only touches 'queued' rows)
      + reconcileRunnerAdmissions (:139-150, only touches 'runner' rows)
  nativeChildLifecycle (delegated-native-lifecycle.ts:128-129)
      re-watches only admitted rows that already have a session_id
  activeCount() (:119-137) still counts the row
```

- **Result:** every such reload permanently uses up one project slot. At this project's limit of 3, three leaks stop all scheduler dispatch in the project, and the status shows "all slots in use". Nothing recovers it except a database edit or raising the limit.
- **Related case:** a bound child that was never prompted spins forever in `monitor()`, which sleeps 150 ms between polls.
- **Evidence:** `probe-native-slot-leak.txt`. After a simulated restart the probe still reports one slot in use (`active: 1`) and refuses the next request.
- **Contract:** the direct-Architect exemption is settled (commit `442eef9af`). The code and `roles.test.ts:318-375` still queue Architect subagent calls; only `planningHost` children are exempt (`planning/reviews.test.ts:306`).

**Corrected recommendation (revised).** Keep the native admission path itself. Future scheduler-owned managed Auditor runs (LZ-305) and other scheduler helpers still need it, and existing rows must stay truthful.

1. **Exempt only direct Architect children.** Do not queue when `call.agent` is `architect` and the parent session is not scheduler-owned. This decides by origin, which LZ-299 already owns. It does not remove admission.
2. **Release dead-owner rows that never bound a child.** In `settle()`, release `kind='native', state='admitted', session_id IS NULL` rows whose owner fails the existing `nativeQueueOwnerGone` check. That check keeps its conservative `EPERM` rule, so this is fenced by process identity. Mark released rows `released`; do not delete them, so history stays intact.

**Regression check:** the probe turned into a test that expects zero slots in use after restart, plus a scheduler-owned helper that is still counted.

**Overlap:** LZ-299 (single admission authority and origin distinction).

### P1-1: an uncertain prompt, session or worktree effect freezes the plan, and its advertised exit is refused (source-derived; recommendation revised)

**The failure trace stands.**

- `plan-step.ts:372-390` returns after reconciling the first `intended`/`uncertain` effect of any task, and calls `cancelRunnerQueue(plan.id)` at `:377`.
- These refuse plan-wide while any non-rerunnable effect is uncertain:
  - `reconcile` (`commands-recovery.ts:596-605`)
  - resume/retry (`:134-137`, `:354-357`)
  - retained repair (`commands-retained.ts:145-148`, `retained-repair-preparation.ts:715-718`)
- The hold advertises `reconcile`, `cancel` (`hold-actions.ts` family `uncertain-effect`). The bundle recommends `reconcile` (`recovery-bundle.ts:218-219`).
- The only working exit for prompt and session effects is cancelling the whole plan. That cancel then supersedes the same effect after 30 s (`cancellation.ts:201-228`).

**Revised: what the host evidence actually supports.**

- **Prompt.** The ID LAZERS sends is its own (`native.ts:1287-1293`, `id: SessionMessage.ID.make(input.id)`). `reconcilePromptEffect` (`effect-reconciliation.ts:175-234`) looks it up only with `session.message.get` (`native.ts:983-1001`).
  - A prompt queued behind a busy turn is an inbox entry. The inbox schema gives entries the same `Session.Message.ID` (`@opencode/schema/session-inbox.d.ts:649`), and `session.inbox.list` exists.
  - So "not among messages" alone does not prove "not sent". A queued prompt simply becomes a message later and then settles normally, so that case is a delay, not a deadlock.
  - Inferring "not sent" from absence also needs the facts below.
- **Unresolved source fact U1:** whether a `session.prompt` call that failed on the client (for example `Permission.DeclinedError` during a reload) can still be admitted later on the server.
- **Unresolved source fact U2:** whether the host deduplicates a second prompt that carries an existing `Session.Message.ID`.
  - The pinned documentation says prompt hooks are "retry-safe, not exactly-once" (`.agents/docs/opencode-api.md:64`).
  - Until U1 and U2 are established, inferring "not sent" could cause duplicate inference: the old session might process the prompt while a retry starts a second worker.
- **Worktree.** `settle-startup` already has the right proof:
  - native, Git, filesystem and session all absent (`startup-recovery.ts:60-85`, `:380-383`, gathered by `observeStartupAbsence` through `prepareStartupSettlement`, `startup-settlement.ts:751-776`)
  - and an explicit `resume` afterward (`commands-retained.ts:364-412`)
  - I no longer recommend deleting it. The real defect is that it is hard to reach.

**Defects behind the stranding:**

1. **Unreachable worktree exit.**
   - `startupSettlementCandidate` accepts only typed native failures, or one exact legacy receipt shape (`startup-recovery.ts:125-163`, `:196-225`, which compares `provenance.sourceFile` and the writer name as exact strings).
   - An untyped transport failure that left nothing behind has no settlement path.
   - For typed failures, `reconcileWorktreeEffect` returns without settling (`effect-reconciliation.ts:241-243`).
2. **Exit never advertised.** `settle-startup` appears in no hold family, no bundle recommendation and not in `architect.md`. The `lz-plan-command` description (`runner/tools.ts:43-47`) attributes "handles startup settlement" to `verify-retained`, which does not handle it.
3. **Plan-wide scope.** One task's uncertain effect stops the step and refuses commands for unrelated tasks in the same plan.

**Smallest safe repair. None of these needs U1 or U2:**

- Limit the early return at `plan-step.ts:372-390` and the refusals at `commands-recovery.ts:135/356` and `retained-repair-preparation.ts:716` to effects of the same attempt or task. Other tasks keep stepping. The uncertain effect keeps its own task blocked, which keeps the no-duplicate-inference rule.
- Let any uncertain `worktree` effect be a startup-settlement candidate, decided by the existing four-way absence proof rather than by error text. Advertise `settle-startup` for those holds, and correct the tool description.
- Stop advertising `reconcile` for the uncertain-effect family while it would be refused (see P2-1). Advertise what actually applies.
- Only once U1 and U2 are established: let a prompt or session effect whose ID is absent from both messages and the inbox, on a quiet session, take the existing `PROMPT_NOT_DISPATCHED` path (`effect-reconciliation.ts:197-231`).

**Regression checks:**

- In a two-task plan, task A has an uncertain prompt while task B still dispatches.
- An untyped worktree failure with nothing left behind settles through `settle-startup` and then `resume`, without cancelling the plan.

### P1-2: one task's condition blocks the whole plan (source-derived; unchanged)

All of these share one `blocked` state and one reason field on the plan:

| Attempt condition                   | Where it is raised                       |
| ----------------------------------- | ---------------------------------------- |
| Pending approval or form            | `worker-observation.ts:225-245`          |
| Background shell or child session   | `attempt-advance.ts:526-545`, `:612-635` |
| Interrupted worker with auto-resume | `:593-609`                               |
| Scope divergence, failed checks     | `verification-review.ts`                 |

What each hold does:

- `plan-step.ts:455` stops dispatch of independent ready siblings.
- `:277` cancels the plan's queued admissions. When they requeue they get a new `queue_order`, so they go to the back (`delegated-agent-capacity.ts:666-687`).
- `runtime-journal.ts:116-120` sends the Architect an outcome with `resume: true`, even for waits that clear by themselves. Any change in the reason text, such as the pending-permission count, sends another one.

Multi-task plans are normal (`architect.md` §Submit), so this cuts parallelism without any resource collision.

**Fix:** keep waits that clear by themselves on the attempt or node, the way `TaskReads.effectiveExecution()` already shows waits. Keep plan-level `blocked` for real Architect decisions.

**Regression check:** while task A waits on a background shell, task B dispatches and keeps its queue position, and the Architect gets no `resume` prompt.

### P1-4: the duplicate-content gate loops, and its exit is not advertised (source-derived; unchanged)

- `exactContentConflicts()` (`store.ts:4354-4421`) matches against every non-disposed task, including integrated tasks and tasks in cancelled plans.
- Admission holds with "Unresolved overlap findings…" (`commands-control.ts:297-302`). The regex classifies that as uncertain-effect (`probe-hold-families.txt`).
- `reconcile` sets the plan running. Dispatch then holds again with "Overlap audit changed before dispatch" (`dispatch.ts:315-318`), and the cycle repeats.
- Relations are written only at plan submission (`store.ts:3956`). The real exits, `lz-dispose-task` or resubmitting with dispositions, are not advertised.
- **Plausible trigger:** cancelling a stuck plan (P1-1) and resubmitting the same task.
- **Fix:** drop the dispatch-time recheck (scope reservations already serialize real overlap), ignore tasks whose plans are terminal, and name `lz-dispose-task` in the hold.

### P2-1: hold actions come from regex on the reason text, not from what commands accept (source-derived)

- `hold-actions.ts:13-110` matches in a fixed order. `probe-hold-families.txt` shows these misclassifications:
  - "Recovery uncertain for scope-instruction…" is read as scope-violation.
  - "Unresolved overlap…" is read as uncertain-effect.
  - "Dispatch failed…baseline…" loses `retry`.
  - Any reason containing a path with "scope" in it is misread the same way.
- The bundle filters only by `planCommandProblem`, which checks plan-state legality and not the effect refusals.
- **Fix:** the code that raises a hold already passes `requestedActions`; make them authoritative. Make `planCommandProblem` include the same effect check that `reconcile` applies.

### P2-2: under capacity pressure a continuation goes to the back of the queue, then gets interrupted (source-derived)

- When an idle worker's slot is released, its next primary request requeues at the tail (`delegated-agent-capacity.ts:666-687`) while it keeps its write-scope reservation.
- While waiting inside `model.request` (`roles.ts:206-209`), the session looks busy with no progress. After 30 minutes (`runtime.ts:247`), `interruptStalledWorker` interrupts it (`attempt-advance.ts:338-378`).
- **Fix:** a requeued attempt keeps its original `queue_order`, and attempts whose admission is queued are skipped by the no-progress check.

### P2-3: a plan in `cleaning` can still be cancelled (source-derived)

- `plan-commands.ts:21-24` accepts `cancel` from `cleaning`, after `INTEGRATION_RECORDED`. The documentation (`runtime-state-machines.md:389`) says integrated work cannot be cancelled.
- `recommend()` suggests "cancel and dispose" for an artifact that is already in the landing branch (`recovery-bundle.ts:190-194`).
- **Fix:** remove `cleaning` from the states `cancel` accepts, and recommend `integrated` instead. This interacts with LZ-305's rule that "reviewed and integrated" is final.

### P2-4: descendant adoption duplicates retained verification (source-derived)

- Adoption verifies a later commit, much as `verify-retained` does.
- Its `held` state exits only to `cancelled` (`lifecycle-machines.ts:153`).
- While an adoption is pending, every other command is refused (`command-pipeline.ts:524-528`).
- It requires an exact owner (`commandAdoptDescendant`; `createAdoption … AND owner=?`).
- `validateAdoption` abandons the run whenever the plan owner is not live.
- **Overlap:** LZ-296 is diagnosing an owner-loss adoption failure. I am not claiming this is the cause.

### P2-5 (was P1-3): a lag in capturing an input turns into an Architect-only hold, and the binding path is hard to discover (source-derived; revised)

**Correction to pass 1.** Input lineage is not incidental metadata.

- `matchesWorkerInput` (`worker-observation.ts:103-150` → `progress/recorder.ts:1583-1631`) already accepts as the same attempt:
  - the assigned message
  - any native user or synthetic input captured for the attempt's own session (`runner_progress` rows with `source='recovery'`, written by `reconcileInputIn`, `recorder.ts:2600-2630`, from the cursor pass in `progress/native.ts:236-248`)
  - admitted progress reminders
- Unrelated and control inputs keep their own handling: stale continuations (`attempt-advance.ts:468-475`), interrupted turns, takeover notices.
- The capture and the turn-input calculation use the same `isNativeInput` predicate (`native-input.ts:9-29`).

**The real defect.**

- `settleUnconfirmedSuccess` (`attempt-advance.ts:690-721`) holds as soon as a completed turn's input is not captured yet. That can be capture lag after a reload, because subscriptions do not replay.
- No path clears that hold automatically. A plain `reconcile` succeeds once capture has caught up, but it costs an Architect turn.
- The only other binding path, `reviewInputID` (`retained-repair-preparation.ts:862-870`), is not in `architect.md` or the hold payload (`workerObservation` is `undefined` there).

**A counterexample that applies to current code.** A captured idle status request such as "are you done?" already counts as the same attempt. Its completed turn goes to verification, where checks, scope review and Architect review still gate acceptance. My pass-1 proposal ("any later input means the task is done") would widen this to uncaptured inputs. I withdraw it.

**Smallest fix:**

- On a mismatch, run the existing session capture pass once more before holding. Hold only if the input is still not captured.
- Put the observed `turn.inputID` in the hold payload, and advertise `reconcile` with `reviewInputID` for that family.
- Authorization lineage stays as it is.

**Regression check:** a user input that is captured late reaches verification with no Architect action, and an input that is never captured still holds and offers a binding action that works.

**Exact-prose note:** `native-input.ts:4-7` lists the pinned OpenCode continuation texts verbatim. If the host changes that text, the classification changes on both sides together, so I found no stranding. It is a dependency to watch on host upgrades.

### P2-6 (was P1-5): archiving Architects stays a requirement; residual risks are in how inactivity is detected and how ownership moves (design risk; revised)

**Standing user decision:** timed-out Architects are archived so inactive sessions are distinguishable. I do not recommend removing archival or its states.

**Why the states are there.** The `recovering-input` and `rolling-back` states protect user input that arrives during a renewal:

- after archival the runtime rescans the source (`architect-renewal.ts` around `:600`, `inspectArchitectSourcePage`)
- uncovered input unarchives the predecessor and rolls ownership back (`restorePredecessorForInput`, `:100-134`; `:298-301`)

**How active sessions are protected.** Archival is refused if the predecessor is busy, waiting for a human, has no idle time, or no longer routes as `fresh`. This is checked at `considerArchitectRenewal` (`:232-245`) and again right before archiving (`:539-552`). Input that races the archive is caught by the rescan above. I found no path that archives a session mid-turn. One limit: a user who is typing but has not sent anything is not observable.

**Residual risks:**

1. **"Timed out" is tied to a cost heuristic, and only checked when there is news.**
   - Archival happens only inside `routeArchitect` → `cold-large` at outcome delivery (`outcome-delivery.ts:548-559`; `architect-routing.ts:62-75`).
   - An Architect below 32k tokens is never archived, however long it is idle (`small-context` reuse).
   - An idle Architect with no incoming notice is never archived at all.
   - So inactive sessions are only partly distinguishable, and the result depends on the cache threshold rather than on a timeout.
2. **Ownership oscillation.**
   - An archived session cannot command, because `validArchitect` requires that it is not archived (`architect-ownership.ts:55-62`). So no oscillation comes from archived sessions.
   - Oscillation needs the predecessor to be unarchived again, either by the input rollback or by the user, and then to issue a command. That re-adopts ownership (`command-pipeline.ts:381-388`, `OWNER_ADOPTED`). The next cold notice then renews again.
   - **Unresolved source fact U3:** whether prompting an archived session unarchives it natively. If it does, a user returning to an old Architect could set off renewal cycles that create successor sessions repeatedly.
3. **Documentation contradiction.** `runtime-state-machines.md:248-249` says "the old session is left alone". Line 17 and the code archive it.

**Smallest repair:**

- Correct the documentation to match the decision.
- Decide archival on an explicit inactivity rule (idle past a timeout and not waiting for a human) that is separate from the cache-cost routing choice.
- Record why ownership moved when a re-adoption reverses a renewal, so oscillation is observable.

**Regression checks:**

- An Architect below 32k that is idle past the timeout is archived.
- A re-adopted predecessor is not renewed again for the same idle period.

### P3: lower-impact items

- **Fallow config gate: proportionality note, no defect.**
  - `dispatch.ts:304-311` and `audit/fallow-gate.ts:37-55` are an explicit contract.
  - It has a guided setup exit (`lz-fallow-config` suggest/set), a profile `audit: "off"` exit, and an automatic release once a config exists (`queue-review.ts` `releaseFallowConfigHolds`).
  - I found no stranding beyond the general cost of holds (P1-2). I withdraw the pass-1 suggestion to run with defaults.
- **Planning review re-prompts after a restart** (`planning/reviews.ts:310-317`).
  - `prompted` lives only in memory, so a run in `starting` is prompted again after a restart.
  - If the host rejects a duplicate message ID (U2), `advanceAgent` catches the error before `observeRun` (`:264-276`) and the run never leaves `starting`.
  - Fix: check whether the message exists first, the way `reconcilePromptEffect` does.
- **Missing worker route is not released automatically.** A "No native worker route" hold (`dispatch.ts:335-337`) needs an Architect `reconcile` after the Models setting is fixed. Fallow holds, by contrast, release by themselves. Releasing on a route change would match.

## Coverage addendum (pass 2)

| System                                  | What I checked                                                                                                             | Result                                                                                                                                                                                                                                                                   | Boundary                                                                                                                     |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Panel actions                           | `tasks/contract.ts:211` (`start` only), `projects/contract.ts:146` (pause, profile, setup, settings), `tasks/rpc.ts:29-52` | Panels issue no plan commands (retry/cancel). `start` needs a live, unarchived project session and the permission assert. No liveness defect.                                                                                                                            | GUI code paths not exercised                                                                                                 |
| Panel streams and status                | `database-events.ts:24-170` (SQLite hook invalidation, shared revision publisher with retry)                               | Invalidations only reach the writing process (`:65`). That is consistent with the single-writer contract (release plan), but writes made by worker threads through untracked connections would not refresh panels. I did not establish which worker threads write.       | LZ-302 owns subscription simplification; windowing and virtual rows not reviewed                                             |
| Status projection                       | `TaskReads.effectiveExecution`, shared `selectSchedulingCandidates`                                                        | Same rule as dispatch, so it reports truthfully. Plan-wide holds (P1-2) show siblings as held.                                                                                                                                                                           | —                                                                                                                            |
| Trajectory capture                      | `progress/native.ts:225-250` cursor pass, `recorder.ts:2585-2630`, `markRecoveryGap`                                       | Capture resumes from a stored cursor and records gaps; dispatch never depends on it except through P2-5 input lineage. The detector never holds a plan.                                                                                                                  | Effort worker and pricing not reviewed                                                                                       |
| Source-context tools                    | `runner/tools.ts:20-23` (map capture is best effort), `context/repo-map-store.ts:40-70`, `tools.ts:408-421`                | A missing map or source never blocks a worker (the worker contract says so). No liveness risk.                                                                                                                                                                           | Repo-worker parsing not reviewed                                                                                             |
| Model routing                           | `dispatch.ts:323-348`, `resolveTaskDispatchRoute` (`:728-745`)                                                             | Persona routes are read fresh at dispatch, so Models edits are authoritative. A node without a persona uses the `plan.model` frozen at admission; this only affects legacy plans because personas are required. Missing-route holds are not released automatically (P3). | `models/` controller and decision worker not reviewed                                                                        |
| Permission routing                      | `roles.ts:190-300` (`model.request` capacity wait, delegation tools removed for workers, `execute.before` guards)          | The Implementor needs an admitted assignment. A finished Auditor assignment is refused. My own direct Auditor session worked (this review). P0-1 and P2-2 come from this file.                                                                                           | Permission rule merging (`:150-190`) only skimmed                                                                            |
| Storage startup and upgrades            | `storage.ts:665-692` `installSchema`                                                                                       | Each module installs in one transaction with a version bookkeeping row. A newer stored version fails closed (`:679-680`). The legacy retirements in `retire-gates.ts` match old reason prose, which is acceptable for one-time migrations.                               | LZ-304 owns transactional upgrades; constructor-time installs (for example `DelegatedAgentCapacity`) not ordered or reviewed |
| Changes and Review stores               | `code-review/integrations/target-store.ts:327-370`, `integration/record.ts:306-361`, discussion machine                    | A moved managed target needs explicit reconciliation (`reconcileObservedHeadIn`), which exists and matches the release plan. Discussions are local annotations with no workflow effect.                                                                                  | LZ-290/296/298 own Changes scope and homes; renderer (LZ-303) not reviewed                                                   |
| Takeover                                | `takeover.ts` through the documentation and `plan-step.ts:391-412`                                                         | Every state has an observable exit. Capacity is held by `holdTaskSlotInTransaction`.                                                                                                                                                                                     | Code review only partial                                                                                                     |
| Retained verification, check activities | `runtime.ts:1110-1160`, `effect-reconciliation.ts:81-104`, check activity reuse                                            | Verification effects re-run; restarts drop in-memory activities and re-run. No stranding found.                                                                                                                                                                          | 2,456-line retained execution not reviewed line by line                                                                      |
| Fallow                                  | gate, `verification-review.ts:370-470`                                                                                     | Runs as a background activity; "pending" does not block the tick. See the P3 note.                                                                                                                                                                                       | Audit engine not reviewed                                                                                                    |
| Planning                                | `planning/reviews.ts:255-412`                                                                                              | One run is retried once (`allSettled` counts attempt 2), and a lost session fails the run. P3 restart risk.                                                                                                                                                              | Draft and resolve flows not reviewed                                                                                         |

### Already fixed (not reopened)

These are current behavior:

- Verification effects re-run.
- Source quarantine and the idle report are gone; idleness is checked live.
- Failures are isolated per plan.
- Stale attempts settle.
- Owner adoption is advisory at admission.
- Submitting a plan admits it.
- Cancelled prerequisites drop their edges.
- Accepted plans can be cancelled.
- The direct role guard and the trailing-assistants idle fixes have landed.

## Overlap with active owners

| Owner                                                        | Overlapping finding                                                                                                                                                                                                                                  |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LZ-299                                                       | P0-1, P2-2                                                                                                                                                                                                                                           |
| LZ-296                                                       | P2-4. Also adjacent: the shared checkout blocks every isolated candidate project-wide (`scheduling-selection.ts:55-66`), and prerequisite containment is measured against the project checkout's `HEAD` (`prerequisite-proof.ts` `resolveBaseline`). |
| Bootstrap Auditor (candidate `56da`/`07def`, not integrated) | No duplication. The P1-1 and P1-2 fixes must keep its held narrowing reservation and scope-instruction effects scoped per attempt.                                                                                                                   |
| LZ-304 / LZ-305                                              | Upgrades; required native Auditor review (P2-3 belongs with it)                                                                                                                                                                                      |

## Invariants to keep

- Lease and fence checks (`fenced`, the scheduler fence, `PlanMovedDuringCommand`).
- Process identity: `nativeQueueOwnerGone` and its `EPERM` conservatism.
- Containment and patch-id proofs that work is integrated.
- Keeping dirty or unmerged worktrees: the held worktree-remove effect, and the four-way absence proof for startup settlement.
- No replay into a session without positive evidence of non-delivery (U1, U2).
- Input-lineage authorization: assigned, captured, reminder.
- Archiving timed-out Architects, with input rollback.
- Running attempts keep their recorded routes, and Live Models edits stay authoritative.
- Scheduler-owned capacity accounting, with planning and direct-Architect children exempt.
- `lifecycle-dead-ends.test.ts`.
