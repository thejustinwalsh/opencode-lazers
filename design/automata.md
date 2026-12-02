# Automata

Historical design for 0.3.0. See [OpenCode Automations](../docs/reference/user-controls.md#automations) for 0.3.1 and later.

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
- **Ownership.** A run owns its session and the native subagents and jobs of that session,
  at any depth. LAZERS workers, planning reviewers, Auditors and continuations can have the
  run's session as native parent; their own tables own them (`ownership.ts`), so a run
  never awaits, stops or moves one. A person's message, a skill a person runs and what a
  LAZERS authority delivers take a session over; what OpenCode writes inside a turn does not.
- **What holds a run open.** Its turn, its native subagents, the jobs OpenCode has not
  delivered, results not yet taken, and the permissions and questions of all of them. A job
  is finished when OpenCode delivers its result, not when its process exits. Nothing else
  in the checkout counts. A command it left running holds it and is named on the run.
- **Stop.** The decision is stored (`stopping`, with the input the session had then) before
  the session is touched, so later input is known by its id. The time decides only when the
  host could not list the input, and a tie is the person's.
  Its untaken message and results are withdrawn, its jobs cancelled, its subagents and turn
  interrupted. It is cancelled once the host reports none left and no execution claim. A
  claim left by a restart is released by waking the session with the message it already
  took, which runs no model step. Input from after the stop is kept, and run when the
  interrupt left it held. A launch in flight checks the decision after every host call. A
  host that cannot answer is asked again on the next pass, in this process or the next. A
  `context` hook ends a stopped run's turn before its model request, however late LAZERS
  loads: OpenCode awaits plugins before a resumed turn's first step.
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

- Artifact content is written, streamed and read in pieces; a revision appears once it is
  whole. Pieces a dead process left are dropped. The panel assembles a saved file or an image
  as one Blob.
- A run in a folder of its own belongs to that folder's OpenCode project until cleanup
  moves its session. Panels opened there read the Automata's project: the session's
  metadata names it, and that project's stored links admit the session and its children.
- A run in another folder needs LAZERS configured there, as any session of it does.
