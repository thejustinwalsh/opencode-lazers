# Independent Opus review: liveness and simplicity

Review the complete LAZERS product for overfitted or pedantic rules that strand
useful work, missing state-machine recovery paths, and unnecessary complexity.
The desired result is reliable forward progress with fewer concepts and less
coordination overhead. Do not assume fewer states alone makes a better design.

This is an independent review, not the active scheduling-control repair. Use the
registered Auditor with Opus. Review current main, record its starting commit,
and recheck symbols before finalizing findings because integration continues.
Read relevant contracts and source; historical reports are leads, not proof.

## Review scope

Trace request → planning → task admission → dispatch → worker → checks → review
→ integration → dependent dispatch → cleanup, including restart and recovery.
Cover the product systems that feed this flow: native adapters, model/permission
routing, source context, trajectories, live verification, Fallow, storage/upgrades,
worktrees/PR targets, and panel streams/status/actions. Distinguish installed
product requirements from this repository's external dogfood-driver procedures.

Look particularly for:

- Valid work rejected or stranded by incidental metadata, exact prose matches,
  stale observations, duplicate authorities, speculative scopes or needless gates.
- Nonterminal XState states without a usable exit; transitions whose effects or
  notifications leave no next actor; lost owners, missed wakeups and silent waits.
- Completed work that never reaches review/integration, dependencies released too
  early, and cleanup outcomes that incorrectly revoke legitimate acceptance.
- Parallelism blocked without an actual dependency/resource collision, retries
  that do not converge, and repeated work or tool calls caused by the design.
- Simpler existing flows that can replace overlapping mechanisms without losing
  user settings, authoritative history, useful worker work or real safety checks.

Relevant starting points: `src/architect.md`, `src/runner/lifecycle-machines.ts`,
`src/runner/plan-step.ts`, `src/runner/scheduling-selection.ts`,
`src/runner/commands-scope.ts`, `src/runner/architect-routing.ts`,
`src/runner/recovery-bundle.ts`, `src/recovery/`, `src/core/load.ts`,
`src/storage.ts`, `design/runtime-state-machines.md`, and
`docs/reference/contributor-contracts.md`. Follow actual callers beyond this list.

## Evidence and proportionality

For each material finding, cite current files/symbols and show the trigger,
resulting state, and missing or ineffective recovery path. Use a focused existing
test, read-only runtime observation or small temporary probe when useful. Mark
reproduced defects, source-derived risks, and already-corrected behavior separately.
Group duplicate symptoms under their cause. Do not invent findings to fill a quota.

Preserve actual authorization, dirty/unmerged work, process identity and memory
lease fencing. Explain why a check is unnecessary before recommending removal.
Prefer the smallest net simplification; do not propose new evidence ceremonies,
arbitrary limits, layers or broad state-machine rewrites as default remedies.

## Boundaries and output

Do not change production code, prompts, settings, workflow data, active sessions
or worker worktrees. Write the review to this directory as `review.md`; supporting
read-only observations may go beside it. Do not commit; the driver will integrate
the report. Keep private records and credentials out of the report.

The original LZ-296 implementor is active. A separate registered Opus Auditor owns
the control repair in `opencode-lazers.worktrees/scheduling-controls-bootstrap`.
Read those changes only as explicitly labelled in-flight context; do not compete
with their writers or claim unfinished code is integrated. LZ-304/305 and the rest
of the 0.3.0 roadmap remain tracked in `.agents/plans/release-0.3.0-20261129.md`.

Lead the report with ranked P0/P1 findings and a short overall judgment. Include
system coverage, concrete failure traces, smallest corrections, regression checks
and what should remain unchanged. Keep recommendations concise and executable.
Return the report path and the highest-priority findings to Architect and driver.
