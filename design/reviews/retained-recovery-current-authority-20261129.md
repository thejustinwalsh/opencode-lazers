# Retained recovery: current-authority review

Status: **not accepted or integrated**. The existing registered Auditor owns the
repair in `retained-scope-recovery-review`. This review issues no live recovery,
replacement worker, reload or publication.

## Authority decision

The owner's explicit decision on 2026-11-29 governs both direct continuation and
recovery of stranded retained attempts:

| Fact                                                       | Required behavior                                                                                           |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Cancellation without a new command                         | Stop dispatch; prompt nothing; retain cancellation history.                                                 |
| Fresh explicit owner resume after settled cancellation     | Evaluate current authority and the exact retained worker binding. Cancellation history alone is not a veto. |
| Multiple linked reservations never delivered to the worker | Prove their lineage and non-delivery; their count alone is not a veto.                                      |
| Foreign, stale, changed, active or uncertain assignment    | Refuse with the concrete current fact that prevents continuation.                                           |

Preserve the exact attempt, session, workspace, native input and configured route.
The repair's original author remains historical attribution; the current owner
authorizes the new command. Preserve useful work, settings and honest failure
history. A passing test that asserts refusal does not establish a valid product
requirement.

## Confirmed safety defects in the earlier candidate

Independent owned-fixture probes against `57e82cd5f` observed:

| Input to explicit resume                              | Observed unsafe behavior                                                                             |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Additional clean commit moving HEAD                   | One prompt saw changed HEAD; plan eventually accepted.                                               |
| Dirty `repair-notes.txt`                              | One prompt saw the dirty checkout; plan subsequently blocked.                                        |
| Artifact capture failed under an owned Git index lock | No new check effects (4 before and after); after unlocking, resume prompted and eventually accepted. |

Each probe kept one exact attempt, session, workspace and policy. Temporary tests
reported 2 pass / 64 assertions and 1 pass / 40 assertions: these are successful
**reproductions of defects**, not successful product verification. Owned fixtures
and temporary harnesses were cleaned; no production state or source was changed.

The correction must distinguish actual failed-check receipts from capture errors,
bind the candidate and revalidate before prompting after native awaits.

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

Existing reservation tracing, prompt receipts, native-message absence, current
owner validation and worker/background checks are reuse points. Do not replace
these facts with a historical-event whitelist, new workflow or another ledger.

## Remaining review

Require positive end-to-end explicit-resume tests for both disputed histories,
including actual same-worker prompting and ordinary verification. Keep cancellation
alone non-dispatching and retain negative coverage for actual changed or competing
assignments, unsettled cancellation, delivered or uncertain inputs and candidate
drift. Review the corrected diff and checks; record the current-fact justification
for every remaining refusal.
