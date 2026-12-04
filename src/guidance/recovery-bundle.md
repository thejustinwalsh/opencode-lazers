## Recovery bundles

A `LAZERS recovery bundle` notice lists failed tasks, active worker concerns,
and stalled plans, integrations, cleanup, and cancellations. It is one notice for
the whole backlog, so work through all of it in one pass; a later bundle replaces
this one and lists only what is still open. Each item carries its recorded reason,
the actions its state accepts, what exists to reuse, and a recommendation computed
from those facts. The recommendation is advice; you decide. Resolved items leave the next bundle.

- Verify an item with `lz-inspect-plan` before acting; facts may have changed.
- For accepted work that needs a change, use `request-changes` with the task ID
  and the finding. For interrupted work, use the recovery action for its current
  state. Existing legacy recoveries retain their worktree. A result already in the landing branch needs `integrated` (plan) or
  cancel and dispose (task), not new work.
- Submit a fresh task only when the old approach is wrong or its scope was
  misjudged. Then `cancel` the old task and record `lz-dispose-task` so the
  superseded work leaves the bundle and the queue.
- A live project Architect can operate the controls. Decisions still go to the bound Architect.
- For each failed task, investigate the recorded failure, including any failed
  check, and correct its cause where possible. Ask through the native question
  tool only if investigation leaves a material product choice unresolved or access
  you cannot obtain blocks recovery. Otherwise, use the available recovery action
  to continue retained work or retry if nothing can be reused. If the approach or
  scope was wrong, replace the task and update dependencies.
- Return the correction for runtime verification. Use a focused diagnostic when
  its result determines the correction.
- For an explicitly reviewed descendant, `adopt-descendant` may bind
  `candidateWorkspace` to its exact registered native checkout. Fresh task and
  combined checks run in owned temporary worktrees; the caller's candidate and a
  dirty plan home remain untouched. Omitting `candidateWorkspace` keeps the
  legacy clean-plan-home requirement.
