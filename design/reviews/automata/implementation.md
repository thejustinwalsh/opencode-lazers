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
| 18  | Fixed for hashing (streamed). Saving still holds the content once: SQLite takes a whole value                                                                           |
| 19  | Fixed in code: images show inline and any revision saves its exact bytes. The save dialog is unverified in Desktop                                                      |

Two further defects were found here: `planningHost` captured one location's session
context (a disposed location could have been called, and core construction counted a
capability failover), and a parked background notice kept a cancelled run's folder.

Two independent probes are superseded, not passing: `P-SHELL` scripts `background` on the
fixture, which now means owned work (`N-SHELL`, the native form, passes); `N-ARCH` asks for
a starting revision in the scratch folder, where an Architect is no longer placed
(`store.test.ts` submits through the registered submitter instead).

## Native evidence

OpenCode 2.4.2 headless in a separate profile (own XDG directories and port, no Desktop),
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

| Suite                                                | Result                                                                     |
| ---------------------------------------------------- | -------------------------------------------------------------------------- |
| `bun run verify`                                     | Clean                                                                      |
| `src/automata`, `src/streams`                        | 268 pass, 0 fail                                                           |
| 129 related files                                    | 2 fail, both also fail on an export of `473303e11`                         |
| The 22 files that failed in the interrupted full run | 111 fail; every one also fails on the export (126 there, which has no Git) |
| Full suite                                           | Not established: the one run was stopped after 142 of 660 files            |

Inherited: missing `runner_integration_reviews` in fixtures, the cancelled-plan refusal
wording, `Settings choose the external model and the slicer`, `Invalid trajectory cursor`.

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
- A stopped turn cut off by a restart is kept stopped in memory only: a second restart before the host resumes it lets it run.
- LAZERS panels have no service in a session placed in a run's folder until cleanup moves it.
- Cross-process stop and lease handoff are tested on the store and engine, not with two live services.
