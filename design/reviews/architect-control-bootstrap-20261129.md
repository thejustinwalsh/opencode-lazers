# Architect repair bootstrap observation

## Observed control gap

LZ-296's original scope reserves broad `src/core/**`, `src/projects/**` and other
modules while its isolated worker remains active. The native queue reports that
reservation as a blocker for otherwise independent work.

`CommandsScope.commandAmendScope()` rejects removal of original scope patterns
and any removal while task writers remain active. `RunnerStore.effectiveWriteScope()`
also unions the immutable original scope into the latest amendment. The task-list
projection's `reservationScope()` mirrors that union. Changing only queued scopes
therefore cannot release the active task's broad reservation.

These are source findings, not permission to discard the worker or bypass actual
shared-checkout collisions. The runtime correction remains under native review.

## Native actions

Architect recorded concern `91379c76-8792-4c53-b810-6c4b813ad673` as reservation
coordination, explicitly not an inferred worker failure or hang. It sent checkpoint
`lz296-roadmap-reservation-checkpoint-20261129` to the same LZ-296 attempt for its
remaining write set, check results and nearest deliverable candidate. The request
preserved the worker, session, workspace and baseline.

Architect then raised form `frm_225654dfa001ZPWgM5qOSfHSST`: a normally dispatched
control repair would wait on the same reservation, so should a direct registered
Auditor or the external driver perform the repair? The driver selected **Direct
Auditor repair** in regular Desktop and checked that the form cleared. This was
one operator answer to a routine execution choice, not a new user product decision.

## Guidance correction

The packaged Architect definition said to delegate implementation through LAZERS,
without naming its already-supported direct registered-Auditor repair path. The
definition now distinguishes ordinary feature delegation from a runtime defect
that prevents its own repair from dispatching: use the registered Auditor, then
review, integrate and retry the blocked flow.

This is a prompt correction. It adds no permission bypass, admission exception,
state, model requirement, task replacement or verification gate. Existing native
permissions and task-assignment boundaries remain in force.

The related worker-advice correction `25e16f9cf` keeps unrelated target edits in
Architect continuity and the integration-review brief. Architect previously
attached a GUI-only target edit as LZ-296 advice even though it changed no worker
action. Both corrections address observed coordination overhead; no token-saving
or autonomous-recovery outcome is claimed from changed prose alone.

## Checks and remaining observation

The Architect/role tests passed: three tests and 74 assertions. Run the regular
server build after verify so the packaged definition reaches the native registry.

The runtime repair must still receive native Auditor fixes, focused behavior
checks, Architect review and integration. Check actual independent worker dispatch,
preserved LZ-296 work, truthful task blockers, and eligible cleanup afterward.
A delivered checkpoint or an answered form alone does not establish that result.
