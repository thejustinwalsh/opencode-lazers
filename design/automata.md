# Automata

Recurring agent work. A schedule fires an occurrence, an occurrence is one run, and a
run is one native OpenCode session. User-facing behavior is in
[user controls](../docs/reference/user-controls.md#automata).

```
 panel ── lz.automata RPC ──► AutomataStore ◄── claimDue ── AutomataEngine.tick
   ▲                              │                              │
   └── automata.* streams ◄───────┘         session.create / prompt / observe / move
                                                                 │
 runner_plans, runner_nodes, tasks, planning_plannings ─ triggers ─► automata_links
```

| Piece                  | Owner                                                                       |
| ---------------------- | --------------------------------------------------------------------------- |
| When                   | `schedule.ts`: calendar arithmetic over `Intl`, shared with the panel       |
| One run per occurrence | `UNIQUE(automata_id, occurrence)`, claimed with the next due time           |
| One driving process    | the project's `runner_leases` row, claimed with the runtime's owner         |
| Wake, project loaded   | a participant of the shared scheduler, host events of open runs             |
| Wake, project evicted  | `wake.ts`: one process timer that boots the location through `location.get` |
| Session and prompt     | native `session.create` / `session.prompt`, keyed by ids stored at claim    |
| Plans and tasks        | their own tables; `automata_links` names them, in the writing transaction   |

## Rules

- **Missed.** Occurrences due while nothing ran are one run for the newest; `missed`
  counts the others and the prompt says so.
- **Overlap.** A due occurrence never starts beside a live run. It is recorded as one
  skipped row that counts every occurrence the same run outlasts. An interrupted run is
  not live: the next occurrence ends it.
- **Pause.** A paused Automata has no due time and does not catch up. The project and
  global dispatch pauses leave an occurrence due until they lift; a run started by hand
  is not held by them.
- **Restart.** A repeated launch reuses its stored session and message ids, which
  OpenCode answers with what it already has. A turn interrupted by a restart is watched
  until OpenCode continues it, a person does, or a later run ends it.
- **What holds a run open.** Its turn, and the subagents, commands, permissions and
  questions of its session and the sessions that one started, at any depth. Nothing else
  in the checkout counts. A command it left running holds it and is named on the run.
- **Stop.** The decision is stored (`stopping`) before the session is touched. Its message
  is withdrawn if the session has not taken it, and its subagents, commands, their pending
  results and its turn are stopped; it is cancelled once the host reports none left. A
  launch in flight checks the decision after every host call. A host that cannot answer
  is asked again on the next pass. When the host itself wakes a stopped session (a resumed
  turn, a late result), it is interrupted again until a person writes to it; a second
  process restart inside that window forgets this and OpenCode resumes the turn.
- **Failure.** The host's own error is stored on the run. The schedule goes on.
- **DST.** A skipped local time runs once, moved forward by the gap; a repeated one runs
  once, at its first instant. Intervals count elapsed time.
- **Interrupted.** Before a run starts, its interrupted predecessors are read as they are
  now. One that was continued keeps the place and the new occurrence is skipped.
- **Folders.** An on-demand folder is recorded before it exists. An artifact run works in
  it; an Architect works and tasks in the Automata's project and has it as scratch space.
  In the folder LAZERS registers only the Automata agent and tool: no project, code or
  core. Cleanup reads every fact again each pass: the plans and tasks the run produced
  finished, its sessions idle, its files kept as artifacts, its sessions moved to the
  project, none left in it, its location retired by the host. What it waits for is the
  folder's reason. A requested delete (`discarding`) skips only the file check and is kept
  until done.

## Host requirement

The timers live in the OpenCode process. OpenCode evicts a location after an hour
without session events, so the process wake loads a project again when it is due. After
a restart the first LAZERS location of any project arms it; a headless server with no
client arms it on its first request.

OpenCode 2.4.2 also ships `experimental.automation`, on by default. It is experimental
and its runs are child sessions or prompts of an existing session, so Automata does not
use it.

## Limits

- An artifact is up to what SQLite stores in one value. The panel shows text and images
  and saves any revision's exact bytes.
- A run in a folder of its own belongs to that folder's OpenCode project until cleanup
  moves its session. LAZERS panels opened in that session meanwhile have no service.
- A run in another folder needs LAZERS configured there, as any session of it does.
