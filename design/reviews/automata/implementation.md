# Automata implementation record

| Fact     | Value                                                                    |
| -------- | ------------------------------------------------------------------------ |
| Worktree | `/Users/tjw/Documents/ChatGPT/opencode-lazers.worktrees/automata-opus`   |
| Created  | OpenCode 2.4.2 `worktree.create` on the live service; returned directory |
| Branch   | `feat/automata`, created in the detached native checkout                 |
| Base     | `473303e11`                                                              |
| Brief    | `design/automata-implementation-brief.md`                                |

## Current correction checks

The subsequent [Stop family correction](stop-family-20261130.md) closes the independent review's manual/command-child P1. Its final native selection passes 25 cases; focused host/engine/hook/store tests pass 112. The integrated 434-test selection below includes that correction.

The parent took over the remaining Stop hook correction after `b501b2033`. Retained native input bindings now survive compaction, delayed original child admission, settlement and wall-clock changes. A known Stop failure prevents the model request. Later distinct human/LAZERS input and foreign workers remain free. See [the Stop correction](stop-hook-20261130.md).

Integrated main: **434 pass, 0 fail**, 4,797 assertions across 40 files, including 25 native cases. `bun run verify` exits 0 (122 existing warnings); 1,800 files typecheck. `bun run build` passes. Logs: `/private/tmp/lz-automata-merged-tests.log`, `/private/tmp/lz-automata-merge-final-verify.log`. [Regular Desktop observation](live-desktop-20261130.md) records manual/scheduled artifact updates and cleanup, separately from those tests.

The regular database contained **no `automata_*` tables** before integration. This is the feature's first installation there; prior candidate schemas ran only in temporary test databases.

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

## Closure reviews

Dispositions of `claude-closure.md` and `claude-final-recheck.md`
(`/private/tmp/lz-automata-adversarial`), and of the parent's `queued-human.test.ts`.

**Cause.** Ownership and completion were read from facts that only correlate with them.

| Question                    | Was read from                  | Is decided by                                                                    |
| --------------------------- | ------------------------------ | -------------------------------------------------------------------------------- |
| Whose session is it?        | native `parentID`              | the LAZERS table that delegated it (`ownership.ts`), else the native parent      |
| Is delegated work finished? | shell or session process state | OpenCode's job ledger: a job leaves it after its result is admitted to the inbox |
| Is the turn over for good?  | the session is idle            | its terminal execution event, which alone releases the claim a restart resumes   |
| Whose turn is it now?       | busy, then any newer synthetic | the producer of the input: a person or a LAZERS authority that names itself      |
| Did it come after the Stop? | a message's time               | the ids the session had at the Stop; a message's time is when it was taken       |
| Whose panels are they?      | the session's OpenCode project | the Automata's project; metadata routes, its stored links admit                  |

| Finding                          | Result                                                                                                                           |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| P0-A worker ownership            | Fixed in `55b4061b5`; native test added                                                                                          |
| P1-B, P1-C, P1-D                 | Fixed in `55b4061b5` and `843e8230a`; native tests added                                                                         |
| P1 in-turn synthetics end a Stop | Fixed. `producerOf`; instruction and output-limit synthetics are the turn's own. The planning review notice now names itself     |
| P1 input in the Stop's own time  | Fixed. `stopped_inputs` holds the ids the session had; both parent tests pass                                                    |
| Late-load resume                 | Fixed by a `session.hook("context")` (`stopped-turns.ts`). `resumable`, kept in memory, and `halt`'s `cutOff` result are deleted |
| Clones share a caller entry      | Fixed. A set of lookups per project id                                                                                           |
| Large save blocks the process    | Fixed. 300 MB: 1.7 s, longest event-loop gap 48 ms, RSS +22 MB (was 1.5 s blocked throughout)                                    |
| Renderer copies                  | Fixed. Each piece becomes a Blob part as it arrives                                                                              |
| Owner lookups scan               | Fixed. Three indexes; the test reads the query plan                                                                              |
| Scratch Start, project actions   | Fixed. `actsForProject`; a Start from a run's folder takes the project's checkout                                                |
| Windows folder routing           | Fixed. Either separator                                                                                                          |
| Nested cleanup, panel admission  | Fixed in `55b4061b5`                                                                                                             |

Why a hook is enough: `SessionRunner.drain` runs `plugins.awaitActivation` before it promotes
input, and again before each step, then triggers `context` before the request. The hook asks
whether the session is a stopped run or its native descendant and whether anyone else took it
over; otherwise it interrupts the turn, which releases the claim. It denies no other turn: in a
cancelled run's session it ends only what the host itself starts (a restart notice or a late
result). A read it cannot make leaves the turn alone.

Superseded probes: `P-SHELL`, `N-ARCH`, `N-CONTROL`, `N-SHELL`, `N-FINISH-RACE`, `C-CHILD`,
`C-NOTICE` and `C-RESTART` script a client without the job ledger, or expect `cancelled` with the
claim held.

### Native tests

`bun test --timeout 120000 src/automata/native.test.ts`: embedded OpenCode 2.4.2 from the pinned
`@opencode/sdk` dev dependency (the same change as main `21a86efb5`), one process per step, its
own home, no listener, no network, a scripted model, the real restart sweep. Not in the package.

| Tests                                                         | Removing this makes them fail          |
| ------------------------------------------------------------- | -------------------------------------- |
| Natural completion: shell and subagent, four runs each        | reading the job ledger                 |
| Killed with a turn, subagent or shell working, then restarted | recognizing a held job result          |
| Stopped before the sweep, restarted: no step; a person's turn | -                                      |
| Killed inside the Stop, swept before LAZERS acts: no step     | the `context` hook (turn and subagent) |
| Instruction and output-limit synthetics do not take over      | `producerOf`'s unnamed case            |
| A person's message during the interrupt, steered and queued   | waking held input after the interrupt  |
| A session in `planning_runs` survives Stop and finishes       | `delegatedSessions`                    |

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

| Suite                                                                                                                                               | Result                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `bun run verify`                                                                                                                                    | Exit 0                      |
| `bun run build:gui`                                                                                                                                 | Exit 0, bundle check passed |
| `src/automata` (native tests included), `src/streams`, panel routing, parent probes                                                                 | 310 pass, 0 fail            |
| Runner lifecycle, native and Start, core, projects, planning, tasks, models, storage, code review, observability, plan workspaces, trajectory tools | 1097 pass, 1 skip, 15 fail  |
| Full suite                                                                                                                                          | Not run                     |

All 15 fail the same way on an export of `473303e11`: 11 for the missing
`runner_integration_reviews` fixture table, and `shared review consumer RPC contracts`, `Settings
choose the external model and the slicer`, `one window and a continue marker`, `runtime selection
and Tasks blockers isolate unrelated plan homes`.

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
- The hook needs LAZERS in the session's location: a run in another folder without LAZERS configured there has none.
- Without `stopped_inputs` (the host could not list input at the Stop) a tie in time is kept for the person.
- `context` does not run for a manual compaction or a title; neither continues the run.
- `experimental.job.*` is marked experimental: the pin matters.
- The module's schema generation stays 1: no earlier candidate may have run against the live database.
- An abandoned upload whose process id was reused stays until that process ends.
- Panels of a run in its own folder, and another repository's task link, are unqualified in Desktop.
- Cross-process stop and lease handoff are tested on the store and engine, not with two live services.
