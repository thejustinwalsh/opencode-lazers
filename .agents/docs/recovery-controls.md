# Recovery controls

These native tools provide a source-attached recovery workflow beside the runtime's own
detection (see "Worker concerns" in `design/runtime-state-machines.md`). All records live in the
project SQLite database and remain separate from task acceptance, scheduler
state, and writer authority.

## Concern and follow-up

1. Inspect an exact source attempt with `lz-inspect-recovery`.
2. Attach or update a concern with `lz-record-recovery-concern`. Supply a stable
   `concernID`, an idempotent `requestID` (or let the native call ID identify the
   request), a bounded evidence list, and the
   inclusive sequence boundary that evidence covers.
3. Record an Architect decision with `lz-disposition-recovery-concern`. An
   acknowledgement names the reviewed boundary; a follow-up names either an ISO
   time or a concrete condition. Both preserve the source version and decision
   history. A due follow-up returns as the concern's next version.

The source attempt, task/spec revision, workspace, worker session, and current
plan owner are validated by the store. Read-only inspection does not prompt or
change runtime state.

## Evidence-based recovery decisions

For a consequential continuation, steering, scope, handoff, or proposed takeover
decision, put a concise rationale in the ordinary disposition reason and cite
supporting evidence. Reuse measured usage and progress from `lz-inspect-trajectory`
when they inform the decision. Include market-valued cost only when an applicable
configured price source supports it; report missing usage or valuation as unknown,
never zero, and treat session-reported charges as diagnostics rather than market
rates. State progress or remaining work as unknown when the available evidence
does not establish them. Weigh failed approaches, demonstrated progress, scope
growth, retained value, and bounded remaining work. Compare the value and effort
of the current worker's next useful step with the coordination and continuation
overhead of continuing, handing off, or taking over. Prefer finishing a bounded
useful outcome in the current worker when the evidence supports it; new findings
do not automatically expand scope, and sunk effort is not a reason to continue.
Record the next observable result or condition (or a specific time) that will
trigger reassessment. Do not invent quotas or automatically escalate to a
frontier/model tier; a takeover or model change requires an explicit Architect
decision and any needed authorization.

A concise rationale can say: “Continue this worker because [observed progress and
retained value], after [failed approaches]; measured usage is [evidence or
unknown] and market-valued cost is [source/value or unknown]. Remaining work is
[bounded work or unknown]; compare the current worker's next step with
[coordination/continuation overhead]. Reassess when [observable result or
condition].” Use only decision-relevant facts and references; this is not a new
valuation or retrospective subsystem.

## Same-worker checkpoint

`lz-checkpoint-recovery-worker` requires a concern on the task of the exact latest
running attempt and the plan's owner. `intent: "status"` asks for an account;
`intent: "correction"` changes the approach and names in `check` the command that will
show it. A checkpoint without an intent is never counted as a correction. The runtime may
send status requests of its own, as itself, to a working session only.

The command and native message ID are stored before steering. `RunnerHost.steerWorker`
checks the session's project, agent, workspace and attempt, rechecks ownership immediately
before the send, and uses `delivery: "steer"` with `resume: false`: an idle worker is not
started. An ambiguous send is never repeated; the transcript settles it.

Prepared, admitted, unknown, seen and answered are recorded apart. Seen means a completed
assistant step followed the message in the transcript; it needs no reply and proves only
that the model was given it. An answer raises a notice derived from the stored response,
so a reload or an earlier decision does not lose it.

A correction's result is derived from the check ledger (`src/recovery/corrections.ts`):

| Runs of its check that began after it was seen  | Result                                     |
| ----------------------------------------------- | ------------------------------------------ |
| none, or only one already in flight             | not rerun                                  |
| passed                                          | passed                                     |
| failed, with no edit or finished turn before it | unattempted                                |
| failed with fewer, or other, failing tests      | improved, changed                          |
| failed the same way after a change              | recurred: one assessment for the Architect |

Nothing is stopped on any result. The Architect decides.

## Durable handoff

1. Architect calls `lz-request-handoff` for the source attempt and provides its
   returned `requestID` to the worker. This explicit request is persisted; it does
   not automatically notify the worker.
2. The assigned source worker sends the complete structured handoff data to
   `lz-verify-handoff`. It persists an immutable draft and runs the existing
   focused review, returning the exact `draftVersion`, `reviewID` and `round`.
   Disabled or unavailable review is recorded as a limitation, never a semantic
   pass.
3. The worker calls `lz-submit-handoff` with those returned identifiers and a
   stable `finalizationID`. It finalizes that exact reviewed version and preserves
   the durable report. There is no separate public draft-submission or third
   finalization tool. The current Architect can then record an appended
   correction with `lz-disposition-handoff`.
4. `lz-read-handoff` retrieves the attached request, bounded drafts/reports,
   corrections, and paged history for the current plan Architect or exact source
   worker.

An Architect reviewing or recovering an existing reservation calls
`lz-verify-handoff` with its `requestID`, `draftVersion`, evidence, and exact
`reviewID`. This reads and reviews the persisted worker-authored draft; the
Architect cannot create or replace draft data. Finalize the exact returned
result with `lz-submit-handoff`, including its `fingerprint` when available.
Durable authorization records identify the current Architect's review without
rewriting the original round reviewer or outcome.

Reports and corrections preserve the original source task/attempt. They do not
prove completion, stopped writes/background work, or authorize another writer.
Use runtime tools for execution transitions and task acceptance.

## Evidence and limitations

The registered-tool behavior tests exercise persistence, append order,
idempotent replay, source ownership, native admission, context association, and
handoff review/read paths using fixtures and a fake native host. In production,
matching synthetic response IDs and native context ordering are observed facts;
they are not a general guarantee of model consumption or worker quiescence. A masked
exit (`test | tail`), a background command and a shell call inside `execute` have no
known outcome and open no episode.
