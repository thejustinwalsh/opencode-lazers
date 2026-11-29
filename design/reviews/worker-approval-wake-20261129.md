# Worker question and scheduler wake — 2026-11-29

LZ-290's original attempt `af1a5e4b-8106-429e-9289-0789d8717ec5`, session
`ses_eaa5adc8331d49599dc4071094aff20c`, asked whether it could change
`test/code-review/reading-experience/registered-rendered-theme.test.ts` after an
annotation generic changed. The task had a recorded `SCOPE_AMENDED` narrowing;
that path required Architect's normal additive scope operation.

The operator's root-scoped `form.list()` missed the form in the worker's
recorded worktree. Reading the actual session location found
`frm_226245d15001ByON3eJvWtjaO0`. The driver answered the already-authorized
single-file correction, confirmed the form cleared and sent the decision to
Architect. Architect recorded that exact path in `SCOPE_AMENDED.additions`.
The same attempt continued into Fallow; no worker or worktree was replaced.
This was a driver intervention, not autonomous product recovery.

## Product correction

`registerProgress()` in `src/progress/native.ts` subscribed to execution and
tool events, but omitted `form.created`, `form.replied`, `form.cancelled`,
`permission.asked` and `permission.replied`. A question can remain inside an
active execution, so completion/idle events do not announce its pending state.
`dispatchNativeEvent()` also read only `data.sessionID`, whereas a new form
carries `data.form.sessionID`.

The corrected subscriber includes those five native types. It reuses
`hostSessionHint()` to resolve event/session identity and requests the existing
scheduler wake for assigned workers. Reconciliation reads current native state
and uses `holdWorkerWaits()` / `holdApprovalObservation()`; no new lifecycle,
polling timer, permission grant or auto-answer mechanism was introduced. The
five-minute fallback cadence is unchanged.

Five new registered-stream regressions failed on unchanged source and pass with
the fix. They cover each form/permission event, the nested create payload and
no scheduler wake for an unassigned session. The composed native progress,
host-session fold, task events and runner continuation suite passes 81 tests /
660 assertions. `bun run verify` passes with existing warnings and no errors.

## Operator correction and remaining observation

The operator's status check now reads forms and permission requests in every
loaded location of the assigned workers and current project sessions. It does
not boot unloaded locations. The last check covered three locations with no
pending inputs; both original workers were active.

The original question was cleared before activation of the product correction.
No new question was injected into a running worker to claim a live pass. Observe
the next natural question's wake and Architect disposition. The driver
intervention above does not prove automatic answering or complete recovery.
