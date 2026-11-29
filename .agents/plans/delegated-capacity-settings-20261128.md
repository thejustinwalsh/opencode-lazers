# Tunable delegated capacity

Authorized 2026-11-28. Extend existing admission/settings authorities, not a
second limiter, persistent store, scheduler per PR or agent framework.
Tracked by **LZ-299**, native OpenAI Luna Max, after LZ-296. Reserved external
Opus **LZ-295** consumes its implemented contract and remains unadmitted.

## Hierarchical delegated admission and Settings contract

Every new delegated execution must have room under each configured applicable
ceiling:

```text
globalSlots: all projects, shared existing admission authority
  └─ project limit: all execution roots in that repository
       └─ stable branch-root/home limit: all bound plans/attempts
```

Preserve stored/default values and existing null/unset semantics. Three is this
project's current choice, not a product maximum or newly imposed default.
Capacity never refuses task creation. Exclude the coordinating Architect;
active delegated implementers, Auditors and research/review/native helpers
share one accounting path regardless of registration route.

Reuse `lazers_settings`, `globalSettingDefs.globalSlots`,
`projectSettingDefs.limit`, `DelegatedAgentCapacity` and existing XState capacity
lifecycles. Use LZ-296's stable selected execution-root/home identity, not task
IDs, ephemeral worktrees, origin revisions or optional PR numbers. Multiple
plans on one root share its count; publishing a PR cannot reset it. Helpers
bound to a task/plan inherit that root. Genuinely project-wide helpers count
toward global/project totals without inventing an arbitrary root.

Provide a configurable root default and explicit root overrides in the existing
settings authority. An absent override inherits the root default; no additional
root ceiling inherits applicable project/global bounds. Clearing an override
restores inheritance, not a copied effective number. Expose configured value,
source/default/inheritance, active/queued usage, effective ceiling and concrete
limiting scope. A root override cannot bypass parent ceilings; effective bounds
and remaining capacity reflect other active roots/projects, not just that root.

### Admission and live changes

Check/reserve all applicable scopes atomically through the existing shared
admissions/settings authority, including competing project runtimes/processes.
Do not reserve global and project/root slots in separate transactions or let
process-local counters/settings caches authorize oversubscription.
Keep durable request identity and exactly-once accounting across retries,
native child binding, idle/release, recovery, resumed execution and restart.

Planning review children are delegated executions too. Route their native
prompts through this same admission/accounting authority, including helpers
created directly by `planningHost` rather than a subagent tool call. Queued
helpers wait without inference and become running only on actual native
execution. A bound helper inherits its proved root; a project-wide planning
helper still counts at global/project scope.

Reconcile already-running review children into truthful shared accounting
without interrupting, restarting, discarding or duplicating their executions.
If observed live work already exceeds a configured ceiling, let it finish and
expose over-limit finishing; new work waits for capacity. Preserve durable
run/session/prompt identities, results and pinned routes across restart, queued
cancellation, retry and lost native observations. Reuse current XState lifecycles
and event-driven wakeups, not a separate review limiter.

Preserve priority/fairness among eligible requests. A full root/project at the
queue head cannot block eligible work for another root/project. Apply the same
selection to workers and native helpers. Capacity eligibility remains separate
from physical checkout/target conflicts and explicit dependencies; do not
weaken those rules or count a scope-blocked request as active execution.

Changes apply without restart. Increases, releases and relevant identity/queue
changes wake eligible work through existing event-driven coordination. Global
changes/releases wake other eligible projects, not just the writer's project.
Decreases let admitted work finish without interruption; new admissions obey
the new value. Report over-limit finishing work truthfully. Preserve live
attempts, configured values, legacy trunk behavior, native settings/permissions
and resource ownership.

### Typed consumer boundary

Publish actual registered settings read/write and usage/status exports for
global/project/root controls in `design/settings-agents/consumer-contract.md`.
Include identity, precedence, inherited/clear semantics, effective bounds,
usage/blockers, authorization, validation/conflict/error shapes and
stream/revision refresh, with positive registered-boundary tests. Proposed names
are not implemented APIs.

LZ-295 remains the sole external Opus Settings UI owner. It consumes concise
global, selected-project and selected-root controls with clear inherited versus
explicit values, effective bounds and active/waiting usage. Preserve drafts and
exact project/server/root identity through switching, reconnect and errors.
No native worker edits the GUI in this producer.

### Source findings

- `src/projects/setting-schemas.ts:35-43` already declares nullable globalSlots
  and project limit; `projects/settings.ts` resolves/writes `lazers_settings`.
- `src/runner/delegated-agent-capacity.ts:95-101,203-247` enforces only project
  limit and project queue head. Reuse its durable admissions and atomic runner
  insertion; do not introduce a separate limiter.
- `delegated-agent-capacity.ts:119-136,274-325,523-606` owns counts, schema,
  canonical identity reconciliation and status. At `983-1017`, native admission
  currently retries on a 150 ms sleep; preserve cancellation/settlement while
  reusing event notifications and cross-project wake coordination.
- `src/runner/roles.ts`, `delegated-native-lifecycle.ts` and
  `lifecycle-machines.ts` own helper binding/release and capacity lifecycles.
  Include native custom workers through that same path.
- `src/planning/host.ts:97-132` creates and prompts native children directly,
  bypassing admission through subagent-tool hooks. `planning/server.ts:146-174`
  constructs that host without capacity. `planning/reviews.ts:237-243,297-372`
  starts selected helpers and observes native execution; integrate queue/recovery
  without blocking observation of other live children.
- `src/planning/reviews.test.ts:306-323` currently asserts planning helpers take
  no delegated admission. Replace that obsolete exemption with shared-accounting
  coverage. Update the contradictory planning-agent statement in
  `docs/reference/contributor-contracts.md` as part of LZ-299.
- Existing Settings surfaces are `src/projects/gui.tsx` (project limit),
  Projects RPC, overview projections and project streams.
- `src/storage.ts:56-66` provides the shared task database location. Use its
  existing durable authority across registered projects, not per-core counters.

## Verification

Exercise public settings writes and actual worker/native-helper registration
and admission against two projects, two real roots and legacy trunk. Reuse
LZ-296 graph fixtures and independently observed admitted counts; pure
`canAdmit` tests are insufficient.

- Different global/project/root ceilings, not only three; inherited defaults,
  explicit overrides/clear and existing-value preservation.
- Shared-root plans count together; distinct roots/projects fill available
  capacity; PR attachment/ephemeral workers do not reset counts.
- Bound research/review helpers inherit root; project-wide helpers count toward
  global/project; coordinating Architect is excluded.
- Exercise actual planning review creation/prompt paths, not only subagent-tool
  dispatch: five selected reviewers plus an existing runner obey applicable
  ceilings, queued helpers eventually run, and restart with queued and active
  children preserves identities without duplicate prompts or leaked/double slots.
  Include pre-existing uncounted live reviews, over-limit finishing, queued
  cancellation, review retry and completion/missing-session settlement.
- Saturated queue head bypass for eligible roots/projects, retaining eligible
  priority/fairness.
- Live increases wake without reload; decreases do not preempt current work;
  new execution observes every configured ceiling.
- Independent runtime/process admission races do not exceed any scope.
  Idle/release/resume, lost child observations, aliases and restart preserve
  ownership without leaks/double charging.
- Settings registered reads/streams match actual eligibility/counts and expose
  inherited/effective values, blockers and over-limit finishing work.
- Legacy trunk, helper lifecycle/cancellation and task creation remain intact.

Run `bun run verify`; new public multi-project/root tests;
`bun test src/runner/delegated-agent-capacity.test.ts
src/runner/roles-capacity.test.ts src/runner/roles-runner-capacity.test.ts
src/projects/settings.test.ts src/projects/rpc.test.ts
src/projects/overview-store.test.ts`; existing scheduling/continuation/cleanup
regressions; and `bun run build:server`. No extra Desktop profile, actual user
settings mutation or separate limiter service.

## Delivery and integration

One coherent systems task owns hierarchical accounting/admission, Settings/status
producer and tests. It follows LZ-296 root identity and the native Settings/
custom-worker producers, without a producer cycle. This global accounting
boundary earns a separate task from execution-home/conflict routing; LZ-296
must not duplicate hierarchical quota enforcement.

LZ-295's reserved unadmitted UI follows this producer and existing Settings
producers. The integrated contract is a dependency, not a human approval gate.
Current Changes presentation, semantics and PR consumers do not gain a capacity
feature dependency.
