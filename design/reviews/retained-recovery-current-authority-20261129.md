# Retained recovery: current-authority review

Status: **the incident-specific recovery proof is rejected for integration**.
The existing Auditor is reducing R1 to ordinary current-fact continuation.
LZ-306 was retried from preserved candidate `df191d563`; all earlier commits and
attempt history remain intact. No reload or publication was performed here.

## Authority decision

The owner's explicit decision on 2026-11-29 governs both direct continuation and
recovery of stranded retained attempts:

| Fact                                                       | Required behavior                                                                                           |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Cancellation without a new command                         | Stop dispatch; prompt nothing; retain cancellation history.                                                 |
| Fresh explicit owner resume after settled cancellation     | Evaluate current authority and the exact retained worker binding. Cancellation history alone is not a veto. |
| Multiple linked reservations never delivered to the worker | Prove their lineage and non-delivery; their count alone is not a veto.                                      |
| Foreign, stale, changed, active or uncertain assignment    | Refuse with the concrete current fact that prevents continuation.                                           |

For resume, preserve the attempt, session, workspace, native input and configured route.
The repair's original author remains historical attribution; the current owner
authorizes the new command. Preserve useful work, settings and honest failure
history. A passing test that asserts refusal does not establish a valid product
requirement.

## Corrected interpretation of earlier probes

Independent owned-fixture probes against `57e82cd5f` observed:

| Input to explicit resume                              | Observed continuation                                                                                |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Additional clean commit moving HEAD                   | One prompt saw changed HEAD; plan eventually accepted.                                               |
| Dirty `repair-notes.txt`                              | One prompt saw the dirty checkout; plan subsequently blocked.                                        |
| Artifact capture failed under an owned Git index lock | No new check effects (4 before and after); after unlocking, resume prompted and eventually accepted. |

Each probe kept one exact attempt, session, workspace and policy. Temporary tests
reported 2 pass / 64 assertions and 1 pass / 40 assertions. Calling these
"confirmed safety defects" was incorrect: a moved HEAD accepted after normal
verification is successful continuation, not an authorization bypass. The dirty
checkout's later fixture failure does not establish a product defect; the
independent review reproduced a task-file-only fixture commit failure and showed
that staged useful work continues successfully. An artifact-capture failure is
also a failed attempt the current owner may resume.

Owned fixtures and temporary harnesses were cleaned; no production state or
source was changed by those probes. They do not justify HEAD/dirty admission
gates, candidate fingerprints, failed-check receipt windows or another recovery
schema. Normal verification must capture and check the resumed worker's result.

## Historical restrictions requiring correction

The earlier `check-failure.test.ts` expected refusal after two legacy reservation
chains, and after legacy fence → public cancel → explicit owner resume. Neither
restriction follows from the authority decision.

Review all consumers of the shared correction, not just fence discovery:

- Recovery selection, preparation, revalidation and atomic admission currently
  require a blocked plan; public cancellation leaves a cancelled plan.
- Admission revalidation separately rejects historical `CANCEL_REQUESTED`.
- Prompt-time receipt reconstruction repeats historical fence proof, including
  wording and reasonless runtime cancellation. Relaxing admission alone can still
  lose the receipt before the worker receives its prompt.

Current owner validation and native assignment, route and activity checks remain
authoritative. Do not replace these facts with a historical-event whitelist,
new workflow or another ledger. Preserve useful behavior tests rather than the
incident-specific proof implementation.

## Remaining review

Require ordinary failed-attempt continuation, repeated continuation, reconcile
and explicit cancel/resume outcome tests, including useful staged or committed
work. Keep cancellation alone non-dispatching and negative coverage for actual
foreign or competing assignments, unsettled activity, changed native routes and
pending forms. Retry may use a new worker while preserving the failed candidate;
preserving work does not require preserving a session at any cost.

The location-shutdown cancellation of LZ-306's question must also be reconciled.
Its index scope was already authorized in task advice; this was not a new product
decision. After activation, inspect pending/cancelled forms and re-answer through
the existing interaction path. Do not add a reload gate or automatically reload
the Desktop window.
