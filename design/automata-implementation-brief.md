# Automata — Opus implementation brief

Historical brief for 0.3.0. See [OpenCode Automations](../docs/reference/user-controls.md#automations) for 0.3.1 and later.

## Goal

Implement recurring scheduled agent work in LAZERS, with an Automata tab for
configuration, run history and linked artifacts. Use Claude Opus for this
implementation. Preserve active workers and the existing roadmap.

## Establish the current implementation

Read `.agents/plans/lazers-scheduler.md` as prior research, then confirm its
assumptions against current code and OpenCode's pinned public API/source. The
November 18 decision was to avoid depending on OpenCode's feature-flagged Schedule
service. Do not assume the proposed replacement was implemented or inherit every
proposed policy from that document.

Current starting points:

- `src/runner/scheduler-coordinator.ts`: `SchedulerCoordinator.register`,
  `sharedScheduler` and `PROJECT_RECONCILIATION_INTERVAL_MS`; process-level shared
  scheduling, not a durable recurring-prompt store.
- `src/core/core.ts`: project registration and `runtime.tick()` execution.
- `src/tasks/schedule/schema.ts`: task-list projections, not recurring jobs.
- `.agents/docs/opencode-api.md`: pinned native sessions, model routing, plugin
  lifecycle and SDK surfaces.
- `src/runner/lifecycle-machines.ts`, `src/database-schema.ts`, `src/models/` and
  the existing task/plan/session/artifact contracts: reuse the relevant authorities.
- `DESIGN.md` and existing Tasks, Models and Trajectory components: native theme,
  narrow panels, compact controls and progressive history.

## Required behavior

The Automata tab lets the user configure a prompt, model and effort, recurring
schedule, execution time and timezone. Show the next occurrence, current activity,
previous runs and linked artifacts. Provide normal create/edit, pause/resume and
manual-run controls with concise, theme-consistent presentation.

Support both forms of work:

- Create or update artifacts associated with the Automata and, where applicable,
  a task. Each run receives relevant prior-run information and its linked artifacts.
  Scheduled artifact agents decide from the available information and previous runs,
  continue without asking questions, and include consequential decisions and
  assumptions in their result. Architect runs retain normal Architect guidance.
- Start an Architect to investigate, plan and task work from the configured prompt,
  supplied inputs or previous results. Link the resulting Architect session,
  plans/tasks as the artifacts; do not copy downstream agents' outputs into a
  separate substitute history.

Allow an optional existing workspace/repository/source, or an on-demand location
for work that is not associated with a repository. Reuse native location/session
APIs and record the actual execution location. Give temporary resources an explicit
ownership and cleanup lifecycle while preserving durable runs and useful artifacts.

Persist schedule configuration, due times, run timestamps, actual model/effort,
outcomes and artifact/session/task links through versioned migrations. Retrieve
history progressively; do not inject the entire run history into each prompt.

## Reliability and scope

Use the existing scheduling infrastructure and XState lifecycle conventions. Define
missed occurrences, restart recovery, overlapping runs and timezone/DST behavior
explicitly. Prevent duplicate dispatch for the same occurrence using durable run
identity and current execution facts. A failed run must expose a useful recovery
action; failure must not silently disable recurring work.

Keep it inside the plugin and native OpenCode lifecycle: no external daemon and no
experimental Schedule dependency. Document the host-running requirement and behavior
after downtime. Do not replace the task runner or introduce a second coordination
system. Reuse model settings, execution and task/artifact authorities where they fit.
Routine implementation choices remain with Opus; raise a material product decision
with the alternatives and their consequences.

## Completion

Demonstrate a real scheduled run, an artifact update with previous-run context, and
an Architect run whose resulting session/tasks can be opened from Automata. Test
restart across a due time, competing participants, overlap handling, timezone/DST,
failure/retry, model/effort selection, migrations and temporary-resource cleanup.
Use controlled clocks and the actual persisted/native boundaries where relevant.

Auto-fix formatting/lint, run `bun run verify` and relevant behavior tests. Coordinate
integration and verify the integrated feature in the regular Desktop; do not launch
another Desktop profile or reload the window without a user request. Report concrete
behavior demonstrated, defects corrected and remaining gaps. A submitted prompt or
successful message delivery alone does not establish a working scheduled run.
