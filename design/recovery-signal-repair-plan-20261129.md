# Recovery signal and execution repair

Status: implemented directly and activated in regular OpenCode, 2026-11-30.
See [checks, live observations and remaining boundaries](reviews/recovery-rollout-20261130.md).
Implement directly here. Preserve native workers, retained commits and the existing task graph.
This is the operator's remediation plan, not an installed agent prompt or another
runtime queue. The user authorizes a regular OpenCode restart after the fixes.

Reviews: [code and reuse](reviews/recovery-signal-code-review-20261129.md) and
[external research with evidence](reviews/recovery-signal-research-review-20261129.md).
Research supports progress-aware assessment, not a proven optimal correction count
or timeout. The 60-minute checkpoint is the user's product decision.

## Outcome

Detect non-converging work from recorded behavior, collect the worker's account,
and give Architect enough information to choose a useful correction or takeover.
Record whether the correction worked. Keep normal implementation and integration
moving without extra acceptance gates or a parallel execution subsystem.

## Pre-review baseline

This section records the original investigation. The code review corrects the
counts, candidate state and `RecoveryBundles` symbol below; its measured findings
supersede this preliminary baseline. Current implementation is in the rollout report.

- `readTrajectoryFacts()` counts runtime `VERIFY` and `REPAIR` transitions;
  worker-run failing shell checks do not increment its verification failures.
- `readTrajectoryTail()` counts consecutive tool-status failures and treats edits
  as file progress. A shell tool can succeed while its command returns exit 1.
  An edit between repetitions can hide an unresolved test failure.
- LZ-305's first implementer run recorded 55 test commands and 30 shell outputs
  containing failures, but no recovery concerns, checkpoint requests or takeovers.
  Four advice revisions preceded execution; revision 5 followed independent review.
- `RecoveryBundleCollector.concernItems()` and `recoveryBundleText()` carry a rule,
  short reason, recommendation and reuse facts, not a worker summary, representative
  failure output or prior steering outcomes.
- `RecoveryCheckpointResponseInput` already contains completed work, approaches,
  blockers and next approach. `recordCheckpointResponse()` persists it without
  notifying Architect. `lz-checkpoint-recovery-worker` sends optional free-form
  guidance, defaulting to a status request. It does not compose a correction brief.
- `TakeoverExecution` already gathers worker handoff and runtime facts. Reuse it.
- `patchPaths()` rejects host patches ending in a newline, dropping observed file
  targets. Fix that before relying on recorded edits. An edit is an attempted change,
  not proof of forward progress.
- Candidate LZ-305 at `bb48ac1ce` adds 3,406 source lines: 855 in execution, 706
  in storage and 308 in worktree orchestration. It has a separate review session,
  prompt and recovery lifecycle over native host/capacity/XState/cleanup primitives.
  Latest observed composition is `671d3c544`; review modules are unchanged there.
  Advice revisions 5–7 identify additional defects. Preserve those findings.
- Main already contains `bdd865e3` (priority-ordered retained repairs), task-scoped
  cancellation at `2d422ccc7`/`702f7c9de`, and `c482c444` (source-grounded prompts).
  Preserve these; do not reimplement them.

## 1. Observe actual failure and progress

Extend existing tool/trajectory producers and `trajectory-facts.ts`, not a second
log or monitor. Record shell command outcome and available exit status separately
from transport/tool status. Use structured host metadata where available. Preserve
the raw observation and report unavailable outcome honestly; do not guess success
from `shell` returning or invent a generic log-parsing framework.
The live native `shell` tool's completed state exposes `metadata.exit` (observed
through `client.message.list`). `Tool.Result.metadata` is also available to the
existing hook. `nativeShellFact()` already records `shell.exit` for native shell
events. Prefer these allowlisted numeric values, including retained-message
reconstruction, over parsing console text or storing arbitrary tool output.

Associate repeated checks with their actual command and available test/failure
identifiers. Keep failure history across intervening reads and edits. A subsequent
passing check resolves that check's failure; unrelated passing checks and file
touches do not. Keep setup/environment failures distinguishable from product faults.
Deduplicate hook/native observations using existing invocation identity.
Fix trailing-newline patch parsing and report omitted target coverage honestly.
Use exact redacted commands and workdirs, not the truncated display label, as check
identity. Keep tool errors, nonzero command exits and unknown/background outcomes
distinct. Replay representative recorded failures and healthy test-first work to
select a notification threshold; repetition alone never recommends takeover.

Read the working set with indexed queries and existing cursors. Reuse the current
five-minute reconciliation and event-driven wakes. No new timer, arbitrary spend
ceiling, attempt deadline or model/provider eligibility restriction.

## 2. Complete the existing checkpoint-to-Architect flow

The user adds a first health checkpoint at 60 minutes of worker execution, even
when no failure rule matches. Count execution from the existing worker intervals,
not time queued. Request a worker self-review and notify Architect once at that
boundary; retain the worker and its work. Persist coverage through existing
checkpoint/concern identities so ticks and reloads do not repeat the first notice.
Architect can let healthy long work continue and choose an appropriate follow-up.
This health check is not a failed repair or grounds for automatic takeover.
Use a distinct health identity excluded from struggling-task presentation. Preserve
its durable outbox coverage during plan-outcome coalescing. Notify at the boundary
with available facts; attach a later worker response without a new alarm. Exclude
recorded approval waits where possible and disclose unavailable timing boundaries.

Reuse the checkpoint tables, tools, worker binding, consumption/response records,
and native steering path. On a new struggle episode, request a concise worker
checkpoint automatically: completed/partial work, attempted approaches and results,
pain points, current blocker, changed assumptions and remaining work. Extend the
existing response only if its fields cannot express that information.

Notify Architect immediately with measured facts and checkpoint status. Do not
hold its investigation or stop the worker while waiting. On response, use the
existing outbox/Architect routing to deliver the worker account and current facts.
Missing, stopped, interrupted or nonresponsive workers retain a factual recovery
path; the worker report is helpful context, never an admission requirement.

Extract only the shared checkpoint delivery operation needed by tools and runtime.
Reuse current native APIs and idempotency identities. No second queue, daemon,
checkpoint store, handoff system or custom model invocation.
Parameterize existing `RunnerHost.steerWorker()`; keep `resume: false` and exact
worker binding. Runtime status requests use the existing runtime actor, never an
impersonated Architect. Observe native message/step ordering to record seen status
without requiring a response. Seen is not proof of corrective action. Contain idle,
replaced or unavailable workers per task; never suppress other notices.

## 3. Deliver one useful recovery brief and track corrections

Assemble a read-only brief from existing task, attempt, trajectory, advice,
checkpoint, concern and handoff records. Include goal/remaining outcome; route;
elapsed work; measured usage with its limitations; representative failed checks
and useful output; recent changes and observed progress; worker account; previous
corrective instructions, delivery/consumption/response, and outcomes since each.
Attach exact source/test references and retrieval pointers for deeper detail.

Send this brief in Architect's notification and focused recovery read. Distinguish
pre-launch advice and scope clarification from an attempted repair. Delivery alone
does not count as a failed correction. Do not dump transcripts or repeat task JSON.

Architect's steering names the diagnosis, what approach must change, useful existing
APIs/tests, remaining outcome, and the check that will distinguish improvement.
Reuse the full task through `lz-get-task`; do not resend it. Preserve useful work.
The same brief supports takeover through existing handoff controls.
Page `recovery_control_events` for history. Share read-only check facts with
`TakeoverExecution.taskFacts`; do not copy `workspaceFacts`, which writes a Git ref.
A new response updates the concern item's identity even after a disposition, so
its notification survives reload and unrelated outcomes. Correct the false
"nothing live" and "idle 1h" text for running workers.

## 4. Make reassessment deterministic without blocking work

Encode the existing guidance's “steer a fresh loop once” rule against a specific
unresolved failure episode, not every failed tool or the whole task's raw size.
After the worker consumes a correction and the same failure recurs without the
specified improvement, notify Architect with a takeover assessment and the
failed correction history. A new diagnosis or demonstrated progress remains visible;
do not reset the episode merely because files changed or a message arrived.
Only an explicitly corrective checkpoint with an identified check counts; old
unclassified advice and runtime status requests do not. The new failing run must
start after the correction was observed, with an attempted change or completed
worker turn. A baseline rerun already in flight is not a failed correction.
Record this recurrence as a new version independently of magnitude doubling.

Architect investigates and owns the final decision: continue for a concrete reason,
send a materially different correction, request a handoff and finish, re-plan, or
ask a human about a missing product decision. Never auto-cancel useful work or
force takeover purely from token count. Include remaining work and marginal cost
when measured, without treating cumulative cached-input tokens as dollars.

Use existing concern versions/dispositions and checkpoint identities. Explicitly
define any needed workflow transitions in `lifecycleMachines`; prefer derived
facts where no new workflow state is needed. Do not add hashes, old-receipt gates,
hidden retry budgets or mandatory human scheduling decisions.

## 5. Consolidate LZ-305 and finish existing work

Inspect its latest retained candidate, pending review and current authority first.
Separate review-specific candidate/participant/target identity and durable findings
from generic execution, capacity, prompting, uncertain delivery, handoff and cleanup.
Preserve the required native Auditor review and Architect final integration decision.

Keep review attempts separate from accepted task attempts; their ownership differs.
Reuse `RuntimeJournal` effects and `EffectReconciliation` for owned worktrees,
`RunnerStore.record` for history, capacity admission and native lifecycle events,
and a tick-driven `advance()` rather than a blocking tool-local execution loop.
Use a typed Auditor report tool instead of scraping JSON from model prose.
Keep a thin adapter for genuine review differences. Consolidate
duplicate lifecycle/identity checks and remove obsolete paths, tools and prompts in
the same changes; do not layer another runner over both. Retain regression tests
and fixes for real defects found in the candidate. Do not delete meaningful review
history or synthesize reviews for already integrated work. Remove redundant
finalize/reconcile workflow states; normal integration records Architect judgment.
Allow unrelated target movement when current ancestry/participant facts hold, not
an exact-head equality gate. Preserve cumulative fixes across resumed rounds.
Cover superseded/rejected review cleanup and every remaining state's recovery exit.

The first Opus review must recommend the smallest concrete consolidation, including
which existing API replaces each duplicated operation. If an apparent duplicate
has a necessary different contract, document that difference instead of forcing it.
Keep unrelated native workers and original Changes repair attempts intact.

Reconcile the current queue after activation: settle LZ-320 cancellation, remove
its temporary optional-plan pause, integrate eligible completed work, and carry
Changes through composition and the regular Desktop walkthrough. Missing operator
observations must not become fabricated reports or a permanent stopped state.

## Checks and rollout

Add behavior regressions for shell exit failure versus tool success; repeated
failure across edits; passing resolution; duplicate observations; checkpoint
request/response wakes; absent workers; reload-safe delivery; complete Architect
briefs; and consumed steering followed by recurrence or genuine improvement.
Check that no extra worker slot, workflow gate or new paid model route is introduced.
Use representative recorded LZ-305 sequences with synthetic/redacted fixtures, not
private transcripts, to demonstrate detection and the resulting recovery brief.
Check the 60-minute boundary, healthy long work, reload deduplication and exclusion
of queue time. Health-check responses must not consume corrective-steering credit.

Run `bun run verify` with auto-fixes and focused behavior suites. Review Opus's
findings and the final diff against the current integrated branch and retained
candidate. Build server/GUI when affected. Commit coherent fixes with configured
identity/signing; push main and notes. No npm/tag/release publication.

Restart the regular OpenCode instance once after fixes, as the user requests.
Check pending forms, preserve worker bindings and worktrees, confirm latest plugin
loading, then observe checkpoint delivery/response/Architect wake and real repair
progress in Desktop. Exercise Changes navigation/loading/scrolling on the integrated
candidate. Record actual results, assistance and remaining defects; message delivery
or green unit tests alone do not establish the completed workflow.
