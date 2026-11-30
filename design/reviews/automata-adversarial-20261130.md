# Automata adversarial review

|                     |                                                                                                                                                                                           |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reviewed            | `f686425aa` on base `473303e11`, all of `src/automata`, its streams, core/index/gui wiring                                                                                                |
| Moved during review | `04f8ae2a2` (docs only), `c665a4d3f` (`agent.md` + the brief). Only production delta since `f686425aa`: one `agent.md` bullet. Probes ran between those commits; no probed symbol differs |
| Host contract       | OpenCode 2.4.2 source at pinned `fc31a48`, unpacked in `oc-src/` here                                                                                                                     |
| Probes              | `claude.test.ts` / `claude.log`, `claude2.test.ts` / `claude2.log` (the second needs a `node_modules` symlink to the worktree beside it)                                                  |

Labels: **[repro-native]** executed through the real `nativeHost`+`automataHost` over a scripted client. **[repro-fixture]** real store/engine/tool over `FakeHost`. **[source]** read, not executed. **[hypothesis]** not established.
Nothing here ran in Desktop, against a live OpenCode service, or with a model.

## P0

### 1. Any running shell in the checkout keeps a finished run open and skips every later occurrence [repro-native]

`automataHost.observe` (`host.ts`) -> `workerObservation` (`runner/native.ts`) -> `decideRun` (`engine.ts`).
`runningShells` counts every running shell whose cwd is inside the session's folder, whoever owns it. That suits an isolated task worktree. The default Automata location is the shared project checkout.

| Input                                                                                                 | Observed                                                    | Expected                                              |
| ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------- |
| Session idle, `succeeded`; one shell `bun dev`, `metadata.sessionID: ses_someone_else`, cwd = project | `background:1` -> `{to:"running"}` (`N-SHELL`)              | `succeeded`; the control without a shell does succeed |
| `background:1` persisting, 5 daily occurrences [repro-fixture]                                        | one `running`, one `skipped` (missed 4), nothing dispatched | recurring work continues                              |

Also caught: a dev server the run itself left up, and two Automata in one checkout. No exit but Stop. The same count blocks `clean`.
**Fix:** count only shells owned by the run's session family. OpenCode's shell tool sets `metadata.sessionID` (`tool/plugin/shell.ts`). Keep the location-wide count for the runner. Separately decide whether a run-owned long-lived shell should hold settlement; as built it holds forever.
**Validate:** `N-SHELL`, plus a run-owned background shell that ends and then settles.
`engine.test.ts` sets `background = 1` directly, so it cannot see whose shell it is.

## P1

### 2. Stop reports "Stopped" without interrupting background work [repro-fixture]

`AutomataEngine.finishStop` checks only `seen.busy`. Idle parent + active child (which the engine itself calls `running`) -> `engine.stop` -> `cancelled`, zero host calls (`P-STOP-CHILD`). The child continues; native subagent completion can wake the parent, so a cancelled run resumes inference [source], and the next occurrence can overlap it.
**Fix:** interrupt active descendants (and run-owned shells) and stay `stopping` until busy, children and owned shells are clear. Do not merely wait, which would become a permanent `stopping`.
**Validate:** parent idle + child active; also parent busy + child active.

### 3. Stop ignores an admitted, unpromoted prompt [repro-fixture + source]

`finishStop` also ignores `pendingInput`. Native `interrupt` clears the doorbell, not the inbox (`run-coordinator.ts`, `execution.ts`). Promotion follows interruptible `prepareContext` (`runner/llm.ts`), so a Stop during startup can leave the prompt parked.

`P-STOP-INBOX`: state `cancelled`, `pendingInput:true`; after 5 passes the on-demand folder is still `active`, because `clean` answers `busy` forever. Any later wake of that session runs the cancelled prompt [source].
**Fix:** in `finishStop`, cancel inbox entry `message_id` through `session.inbox.cancel` (`native.ts` already calls it in `cancelOutcome`), then finish only when busy and pending input are both clear.
**Validate:** the probe, plus an embedded/native host interrupted before first promotion. `FakeHost.prompt` sets `busy` synchronously and never holds input, so the new launch-race tests and the parent's passing recheck cannot see this.

### 4. An Architect in an on-demand folder cannot submit tasks [repro: function boundary]

The schema now accepts it and `engine.test.ts` "an Architect can run in an on-demand folder" passes by scripting the reply "Researched.". In a real on-demand folder `startingRevision` throws `Cannot record Git starting revision; check repository access and HEAD` (`N-ARCH`), which is what `submitTask` provenance uses. `design/automata.md` Limits mentions "its own refusals"; the brief requires this kind to investigate, plan **and task**. User-controls docs state no limit. Configuration was widened; behavior was not delivered.

If the agent runs `git init` or clones, submissions belong to the **folder's** OpenCode project (`Project.resolve`: markerless canonical = the folder). Cleanup then retains it because `.git` is unsaved, but **Delete folder** (`clean(discard)`) never checks for owned plans/tasks [source]. The folder-removed-with-a-task outcome in `P-ARCH-ONDEMAND` uses a hand-written `unborn` provenance: evidence that `clean` has no ownership check, not a reproduced end-to-end loss. Moving the session also changes its project, so `validArchitect` no longer matches a plan left in the folder's project [source].
**Fix:** needs a product choice. (a) Task into the Automata's project: the Architect session stays in the project and the folder is its scratch space. (b) The folder is a real repository whose lifetime follows its plans. (a) is smaller and keeps links openable. Either way, refuse discard while live plans/tasks belong to the folder.
**Validate:** submit through the registered `lz-submit-task` from that location; open the task from Automata after cleanup.

### 5. Cleanup deletes the folder when the host refuses to retire it [repro-fixture, real adapter]

`automataHost.retire` discards the result. `retireWorktreeLocation` _returns_ `active-session` / `unavailable` / `current-location`; it does not throw. With `active-session`: folder removed, state `removed` (`P-RETIRE`). The existing test makes `retire` throw, which this path reports as a value.
**Fix:** proceed only on `evicted` / `not-loaded`; otherwise return `busy`. A missing optional method must not count as retired either.
**Validate:** one test per returned status through the real adapter.

### 6. Delete folder fails on its first click and forgets the decision [repro-fixture]

A retained folder still holds its sessions; `clean(discard)` admits their move, re-reads and returns `busy`, because native moves land later. `P-DISCARD`: `BUSY: The run's session is still working in that folder` (false: it is idle). After the move lands and 5 passes, still `retained`, folder present. `locationsToClean` excludes `retained` and discard is not stored.
**Fix:** record a `discarding` location state (XState) that the scan includes; answer ok once recorded.
**Validate:** the probe with `deferMoves`, and restart between click and landing. The current discard test uses immediate moves.

### 7. Every on-demand run registers a permanent LAZERS project [repro: registration boundary]

Each folder is its own OpenCode project, whose location loads a LAZERS core, which calls `registerProject`. Five folders created, registered and deleted -> five rows with codes such as `RUN4`, `RUN5` (`N-PROJECTS`). The probe calls `registerProject` directly; that a run loads the core is [source] (`index.ts`, `core.ts`). A daily Automata adds one project, code, alias and path per run. OpenCode archives its row when the folder goes; LAZERS does not.
**Fix:** do not register project identity for folders under `automataRoot`, or remove it when the location is `removed` and owns nothing.
**Validate:** load and evict the actual location; compare registry rows.

### 8. Plans are not openable; tasks from another repository open against the wrong project [source]

`RunDetail` gives `onSelect` to `task` and `artifact` only; plan and draft rows are inert. `openTask` in `panel.tsx` always passes `connection.project`. A run in a `directory` of another repository (or finding 4b) links tasks owned by that project, while `tasks.*` streams filter to `task_schedule.project_directory` of the service, so the target does not resolve. The brief requires linked plans/tasks as the results and that they can be opened.
**Fix:** carry the owner's `project_directory` (and a session there) in `automata.links`; add plan/draft openers.
**Validate:** DOM test with a foreign-project link asserting the opener target, then regular Desktop.

### 9. The brief changed inside the candidate [confirmed from git]

`c665a4d3f` adds "Scheduled artifact agents ... continue without asking questions" to `design/automata-implementation-brief.md` and, in the same commit, reverses the `agent.md` bullet from asking on material ambiguity to "Do not ask questions". `f686425aa` had removed an earlier no-question rule; this review's request lists that rule as unsupported. I could not determine who requested the change. If the user did, code and brief agree and nothing is wrong. Otherwise restore both.
The instruction is prompt text only: the question tool and the `waiting` state remain, which is right for permissions.

## P2

| #   | Symbol                         | Input -> observed                                                                                                                                                                                                                                                                                                                                       | Correction                                                                          |
| --- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 10  | `automataHost.observe`         | Turn ends between its two reads: `outcome:"interrupted"` with `busyAt 50, idleAt 90` -> run `interrupted` **[repro-native `N-FINISH-RACE`]**. The next pass heals it, but a due/manual claim first makes it `failed: Interrupted; a later run took over`, losing the result. The `observationUnstable` guard never fires with `messages:false` [source] | Use the later read's outcome/idle time, or reread when `idleAt >= busyAt` disagrees |
| 11  | `claimDue` / `endInterrupted`  | Interrupted run continued by a person, due in the same pass -> old `failed` while busy, new `running` busy **[repro-fixture `P-OVERLAP`]**. Events narrow the live window; the claim still uses stored, not current, facts                                                                                                                              | Observe interrupted runs before claiming; same for `claimManual`                    |
| 12  | `settle` / `finishStop`        | Stopped run: `model_json` null, tokens null **[repro-fixture]**. Brief asks for actual model/effort                                                                                                                                                                                                                                                     | Record reply facts on cancel; same for interrupted -> failed                        |
| 13  | `tool.ts inside(forWrite)`     | `read-artifact path:"link.txt"` where the link points outside -> outside file overwritten **[repro-fixture]**; its comment says links are followed and checked                                                                                                                                                                                          | Resolve or refuse an existing link at the final component                           |
| 14  | `tool.ts inside`               | Session continued after cleanup moved it: `save-artifact path` -> `ENOENT realpath <removed folder>` **[repro-fixture]**                                                                                                                                                                                                                                | Use the session's current folder                                                    |
| 15  | `clean` retain                 | 10,000 unsaved files -> 302,822-character `location_reason`, sent with every run-history row **[repro-fixture]**                                                                                                                                                                                                                                        | Store a count and short sample; list on demand                                      |
| 16  | `tick` clean catch             | Move fails every pass: `state active, reason null`, run error null **[repro-fixture]**; no user-visible recovery                                                                                                                                                                                                                                        | Store the error as the location's reason                                            |
| 17  | `claimManual`                  | Archived Automata accepts a run **[repro-fixture]**; the panel hides Run now but still offers Run again                                                                                                                                                                                                                                                 | Refuse in the store, or allow consistently in both                                  |
| 18  | `unsavedFiles`, `saveArtifact` | Whole files read into memory to hash/store [source]; contradicts the streaming data rule                                                                                                                                                                                                                                                                | Stream the hash                                                                     |
| 19  | `ArtifactView`                 | A binary artifact cannot be opened or exported from the panel [source]                                                                                                                                                                                                                                                                                  | Add open/save                                                                       |

## Earlier findings, rechecked

| Finding                                       | At this HEAD                                             |
| --------------------------------------------- | -------------------------------------------------------- |
| Architect + on-demand rejected                | Schema fixed; behavior is finding 4                      |
| Prompt after cancel during `host.create`      | Fixed for that race; adjacent races are 2 and 3          |
| Cold inventory cut at 10000                   | Fixed: pages to the end                                  |
| `clean` removed before a move that could fail | Fixed: move, re-list, then remove. 5, 6, 16 are adjacent |
| No-question rule                              | Removed, then reinstated; finding 9                      |

## Reuse

- `sharedScheduler`, the runner lease, XState transitions, native sessions and existing task/plan tables are reused. Links are triggers on the owning tables, not a second history.
- `AutomataWake` is an extra process timer. I found no existing owner that can load an evicted project, so it appears necessary. It is one timer per database and none when nothing is scheduled.
- The artifact store is new; I did not establish whether an existing artifact authority could hold revisions. OpenCode's experimental automation service is deliberately unused, as the brief requires.

## What tests hide

| Double                                           | Cannot show                                                   |
| ------------------------------------------------ | ------------------------------------------------------------- |
| `FakeHost.prompt` busy at once                   | inbox-held input, 3                                           |
| `background` set as a number                     | shell ownership, 1                                            |
| `retire` throws                                  | returned refusals, 5                                          |
| immediate `move` in the discard test             | 6                                                             |
| scripted Architect reply; tasks inserted by hand | submission boundary, 4                                        |
| panel test calls operations directly             | RPC authorization, real tabs/openers, 8                       |
| happy-dom                                        | any layout: the 400px container rule was read, never rendered |

## Executed

- `bun test --timeout 120000 src/automata src/runner/lifecycle-dead-ends.test.ts src/runner/lifecycle-machines.test.ts src/streams/`: 241 pass, 0 fail, at `c665a4d3f`. `bun check`: no type errors. I did not run `bun run verify`, because it rewrites source.
- My schedule sweep: 51,100 daily occurrences, 10 zones, 7 times, 2 years: strictly increasing, one per local day, 0 violations. Weekly/monthly were not swept.
- Passing existing coverage inside that run: 4-process claim, migration from simulated older tables, retry, prior-run prompt, artifact conflict, wake paging and a DOM create/run/retry/stop flow.

## Not established

- No real scheduled model turn, artifact update by a model, or Architect run opened from Automata. The three demonstrations the brief requires are unsupported by anything I saw; `design/reviews/automata/implementation.md` held only worktree facts when I last read it.
- Native create/prompt/move/interrupt, real restart across a due time, cold `location.get` boot after eviction, real question/permission replies, plugin reload and resource disposal.
- Desktop, narrow panel, keyboard focus, navigation in the real app.
- [hypothesis] After a server restart, `finishStop` may see an orphaned claim as idle and cancel just before OpenCode's resume sweep wakes the session.
- [hypothesis] Eviction of an on-demand location while its run waits on a question.
- [hypothesis] A location outside this project where LAZERS is not configured has no `lazers-automata` agent.

## Parent dispositions

- Finding 9 is resolved by the user's explicit decision: scheduled artifact Automata
  choose from the available information, continue without questions, and include
  consequential decisions and assumptions in their output. Candidate commit
  `c665a4d3` records that decision in both the prompt and brief. This is not
  unauthorized prompt drift. Architect runs retain normal Architect guidance.
- The parent's three original probes pass on the corrected candidate; that does
  not close the review's adjacent stop, inbox, cleanup or routing findings.
- Findings 1–8 and 10–19 require source-based disposition and repairs where confirmed.
  The candidate is not integrated. No intent is inferred from defects.
