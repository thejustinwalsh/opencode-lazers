# Automata implementation record

| Fact     | Value                                                                    |
| -------- | ------------------------------------------------------------------------ |
| Worktree | `/Users/tjw/Documents/ChatGPT/opencode-lazers.worktrees/automata-opus`   |
| Created  | OpenCode 2.4.2 `worktree.create` on the live service; returned directory |
| Branch   | `feat/automata`, created in the detached native checkout                 |
| Base     | `473303e11`                                                              |
| Brief    | `design/automata-implementation-brief.md`                                |

## Review findings

Dispositions of `design/reviews/automata-adversarial-20261130.md`.

| #   | Result                                                                                                                                                                  |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Fixed. `observe` counts only the run's session family: turns, subagents at any depth, and shells whose `metadata.sessionID` is in it. A run's own shell holds it, named |
| 2   | Fixed. Stop interrupts subagents and removes owned shells, and stays `stopping` until the host reports none                                                             |
| 3   | Fixed. Stop withdraws the run's message through `session.inbox.cancel`; also the results of work stopped with it, which left a parked notice in a native run            |
| 4   | Fixed as directed. The Architect's session is in the Automata's project; its folder is scratch, kept while its plans or tasks are open                                  |
| 5   | Fixed. Cleanup proceeds only on `evicted` or `not-loaded`                                                                                                               |
| 6   | Fixed. `discarding` is stored and finished across deferred moves and restarts                                                                                           |
| 7   | Fixed. A run's folder loads only the Automata agent and tool; `registerProject` refuses it as a project                                                                 |
| 8   | Fixed. Links carry the owner project, session and task; tasks, plans and drafts open, in another repository's session when it owns them                                 |
| 9   | Not a defect (user decision); `c665a4d3f` kept                                                                                                                          |
| 10  | Fixed. Execution facts are read before and after the live ones and read again when they differ                                                                          |
| 11  | Fixed. Interrupted predecessors are observed before a claimed run launches                                                                                              |
| 12  | Fixed. Cancelled and interrupted runs record model and usage; usage is the session's total                                                                              |
| 13  | Fixed. An existing link at the final component is resolved and checked; writes replace by rename                                                                        |
| 14  | Fixed. Paths resolve in the session's current folder                                                                                                                    |
| 15  | Fixed. A count on the run; files are rows read a page at a time                                                                                                         |
| 16  | Fixed. The folder's reason says what it waits for or what failed                                                                                                        |
| 17  | Fixed. The store refuses an archived run; the panel hides Run again                                                                                                     |
| 18  | Fixed. Content is hashed, stored, streamed and read in 128 KiB pieces                                                                                                   |
| 19  | Fixed in code: images show inline and any revision saves its exact bytes. The save dialog is unverified in Desktop                                                      |

Two further defects were found here: `planningHost` captured one location's session
context (a disposed location could have been called, and core construction counted a
capability failover), and a parked background notice kept a cancelled run's folder.

Two independent probes are superseded, not passing: `P-SHELL` scripts `background` on the
fixture, which now means owned work (`N-SHELL`, the native form, passes); `N-ARCH` asks for
a starting revision in the scratch folder, where an Architect is no longer placed
(`store.test.ts` submits through the registered submitter instead).

## Closure review

Dispositions of `/private/tmp/lz-automata-adversarial/claude-closure.md`.

**Cause.** Ownership and completion were read from facts that only correlate with them.

| Question                    | Was read from                  | Is decided by                                                                    |
| --------------------------- | ------------------------------ | -------------------------------------------------------------------------------- |
| Whose session is it?        | native `parentID`              | the LAZERS table that delegated it (`ownership.ts`), else the native parent      |
| Is delegated work finished? | shell or session process state | OpenCode's job ledger: a job leaves it after its result is admitted to the inbox |
| Is the turn over for good?  | the session is idle            | its terminal execution event, which alone releases the claim a restart resumes   |
| Whose turn is it now?       | the session is busy            | who wrote the newest input: the run, its own work, or someone after `stopped_at` |
| Whose panels are they?      | the session's OpenCode project | the Automata's project; metadata routes, its stored links admit                  |

| Finding | Result                                                                                                                                                                  |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0-A    | Fixed. `descendants` and `ownedJobs` leave out delegated sessions and everything below them; OpenCode's report of a LAZERS worker to its parent is not a run notice     |
| P1-B    | Fixed. Jobs are read before the active and inbox facts; a held result wakes the session; `experimental.job.updated` and `session.inbox.enqueued` replace `shell.exited` |
| P1-C    | Fixed. A cut-off claim is released before `cancelled`; `stopping` is stored and finished by the next process                                                            |
| P1-D    | Fixed. `stopped_at` splits own work from later input. The native run below found one more case: input landing between the read and the interrupt stayed held            |
| Panels  | Fixed. `resolvePanelProject` routes a run folder; `actsForProject` admits by the run's links, for panels, tools and models                                              |
| Cleanup | Fixed. Nested sessions and loaded locations in a run's folder keep it                                                                                                   |
| Content | Fixed. No whole-value read or write                                                                                                                                     |

Superseded probes, with the reason they cannot pass unchanged:

| Probe       | Reason                                                                                             |
| ----------- | -------------------------------------------------------------------------------------------------- |
| `P-SHELL`   | Scripts `background` on the fixture, which now means owned work                                    |
| `N-ARCH`    | Asks for a starting revision in scratch, where an Architect is no longer placed                    |
| `C-CHILD`   | Its `session.get` answers an ended record for an executing child; `engine.test.ts` covers the case |
| `C-RESTART` | Expects `cancelled` with the claim still held; the claim is now released first                     |

The other probes pass with `experimental.job` and delegated ids supplied to their fixtures.

### Reproductions

Embedded OpenCode 2.4.2, no listener or Desktop, scripted model, real sweep except where
named. `bash /private/tmp/claude-501/embed2/seq.sh <mode>...` runs modes as consecutive
processes on one database (`native.mjs` beside it).

| Modes                              | Observed                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------- |
| `e2e.mjs 6` (review), both folders | 0 of 6 and 0 of 6 settled without the final report; the review had 3 and 2            |
| `sub-run`                          | 0 of 4 settled before the subagent's result was taken                                 |
| `sub-crash sub-restart`            | Child resumed; settled with its result                                                |
| `shell-crash shell-restart`        | Restart notice admitted without a wake; woken and settled                             |
| `A-crash B-stop C-sweep D-person`  | Claim released before `cancelled`; 0 model calls after restart; a person's prompt, 1  |
| `A-crash B-stopdie C-now D-person` | Killed inside the release, 3 of 3: `stopping`, then `cancelled`, 0 calls; a person, 1 |
| `A-crash B-stopdie C-sweep`        | Project loaded 1.5 s late: OpenCode's resumed turn ran first, 1 call (Gaps)           |
| `A-crash C-sweep`                  | Not stopped: resumed and succeeded                                                    |
| `human-stop`                       | Before this fix 0 of 1 held messages ran; now 2 of 2 queued and 2 of 2 steered        |
| `own-stop`                         | A child named as delegated neither held its native parent's run nor ended with it     |

`B-*` replaces the sweep with nothing, so the stop meets the claim. `own-stop` injects the
delegated ids; `ownership.test.ts` uses the runner's own tables: Stop leaves a plan's
worker, which then completes.

## Native evidence

From the earlier handback, before the closure changes. OpenCode 2.4.2 headless in a separate profile (own XDG directories and port, no Desktop),
this worktree's `dist/server.js`, and a scripted in-process language model: no inference.

| Scenario                              | Observed                                                                               |
| ------------------------------------- | -------------------------------------------------------------------------------------- |
| Two scheduled artifact runs           | 6 and 21 ms after due; the second read revision 1 and saved revision 2                 |
| On-demand artifact run                | File saved as an artifact, session moved to the project, folder removed                |
| Architect, project and on-demand      | Session in the project; `lz-submit-task` linked `PRO-1`; scratch kept while it is open |
| Question                              | `waiting`, then Stop: cancelled                                                        |
| Own background shell; unrelated shell | Held and named, removed by Stop; the unrelated one held nothing and kept running       |
| Stop mid-turn and during launch       | Cancelled, not active, inbox empty, model recorded, folder removed                     |
| Project evicted before due            | Process wake booted it; run started 408 and 454 ms after due                           |
| Service down across due times         | One late run with `missed` 1; the run in flight was resumed and settled                |
| Projects registered                   | The project and the home folder; none per run                                          |

## Tests

| Suite                                                                                                                | Result                      |
| -------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `bun run verify`                                                                                                     | Exit 0                      |
| `bun run build:gui`                                                                                                  | Exit 0, bundle check passed |
| `src/automata`, `src/streams`                                                                                        | 280 pass, 0 fail            |
| Runner lifecycle and native, core, projects, planning, models, storage, code review, host sessions, trajectory tools | 817 pass, 1 skip, 3 fail    |
| Full suite                                                                                                           | Not run                     |

The three fail the same way on an export of `473303e11`: `shared review consumer RPC contracts
publish the agreed operation names`, `Settings choose the external model and the slicer`,
`one window and a continue marker` (`Invalid trajectory cursor`). Earlier handbacks also
found missing `runner_integration_reviews` in fixtures and the cancelled-plan refusal wording there.

## Desktop walkthrough (parent)

Integrate, build server and GUI, reload the service; the window needs the new GUI bundle.

1. `/lz-automata`: empty state, **New Automata**; check the form and the next-occurrence line at 360 and 420 px.
2. Artifact, every 1 minute, this project, cheap model and effort: **Run now**, read the report and artifact, let a scheduled run update it, open revision 1 and **Save file**.
3. Start a dev server in the checkout from another session; the next run still settles.
4. Architect, **A new folder each run**, asking for one small task: open the session, the task and the plan from the run; the folder says what it waits for.
5. A prompt that runs a long background command: the run names it; **Stop** ends it.
6. On-demand run that leaves a file: reason, file list, **Show folder**, **Delete folder**.
7. A binary artifact: **Show image** and **Save file** (check the bytes).
8. A folder of another repository: its task link opens that repository's session and Tasks.
9. Pause, Resume, Edit, Archive, Restore; keyboard through list, details and form.

## Gaps

- Desktop, layout in the real theme and the binary save dialog are unqualified.
- A Stop killed before it released the claim can lose to OpenCode's own resume: if the project loads after that turn ended, the turn ran.
- The sweep choosing a session just before its claim is released is handled in memory; a second kill inside that window is untested.
- Panels of a run in its own folder, and another repository's task link, are unqualified in Desktop.
- Cross-process stop and lease handoff are tested on the store and engine, not with two live services.
