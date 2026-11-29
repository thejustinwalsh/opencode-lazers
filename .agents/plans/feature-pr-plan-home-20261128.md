# Feature-PR plan execution homes

Authorized clarification, 2026-11-28. This extends the existing integration-target
feature; it does not replace its target store, proofs, state machines or scheduler.
Tracked feature: **LZ-296**, native OpenAI Luna Max. Runtime task/plan records
remain authoritative for execution state. Settings is supporting work, not a
whole-plan prerequisite for execution-home binding or concurrent feature roots.
Reuse implemented canonical settings and native agent adapters; do not duplicate
the pending supplement/custom-worker producers or wait for their UI. Compose
those producers against the saved home/target boundary when they become available.

## Durable feature-PR plan home

The user opens OpenCode in an existing trunk or feature worktree and creates a
plan/tasks there. Preserve that original session, worktree, branch and pinned
starting revision as origin history. The initial execution home comes from that
validated creator workspace; represent the selected execution home/integration
target and its evolving observed head separately from origin history. A feature
branch may exist before a PR is published; associating an existing PR later does
not change execution identity. Native parallel attempts land back into the
selected user-owned base/target.

Completing the plan proves integration into that feature target. It does not
require main to contain the changes, switch main's branch, merge the external
PR or delete the user-owned base worktree.

```text
Repository → one core / settings / total delegated capacity

Origin(session, worktree, branch, starting revision) → Plan A
                                                      ├─ Task A1 → Attempt A1
                                                      └─ Task A2 → Attempt A2
                                                         ↑ dependency A1
Plan A ── selected home/target ──→ Target T ←── Plan C
                                 home + branch/base + observed head + optional PR
Plan B ── selected home/target ──→ Target U

Attempt → exact session + source revision + native worktree/resource
        → resulting artifact → recorded landing range on T or U
```

Preserve this graph through existing PlanInput dependencies, runner
plans/nodes/attempts, integration targets/lineage and XState transitions.
Origin, selected execution home, changing head observations, source artifacts
and actual landed ranges are distinct facts, not interchangeable directory or
commit fields. A target can serve several plans; do not force a single tree.
Persist only missing linkage, reusing existing immutable provenance/history
and target authority. Task provenance alone is not routing. No graph database,
second scheduler, agent framework or per-branch settings partition is needed.
Exact helper/schema names remain implementation details, not existing APIs.

Keep repository/canonical-project identity, settings and resource ownership
separate from a plan's execution directory. Do not globally redefine
`TaskRuntime.directory` or create a project/settings partition per PR worktree.

### Required public behavior

- Normal plan submission, stored-plan tasking and manual Start must bind new
  work to the correct execution home. Default source commits come from that
  home, not unrelated canonical main. Preserve explicit historical baseline
  selection semantics where supported.
- Shared attempts execute in their own plan home. Isolated roots and dependent
  attempts use a valid current dependency/target baseline, retaining conflict
  resolutions and exact source/landed identities. New attempts must not blindly
  reset to the original starting commit. Preserve the original start and each
  attempt's actual admitted source revision independently.
- Public controls can associate the plan with an existing external PR through
  the existing target authority. Different plans may bind different base
  worktrees/branches/PRs in the same repository without changing shared settings
  or bypassing normal capacity and scope scheduling.
- Integration, combined/retained verification, continuation and fresh Architect
  recovery resolve the saved plan home/target. A caller running elsewhere must
  not silently redirect the plan to that caller's checkout or canonical main.
- Inspection and recorded observations expose origin, selected home/target,
  evolving head, task/dependency and exact attempt/resource/landing links.
  Missing, foreign, moved or branch-mismatched homes produce actionable existing
  recovery behavior, never silent fallback or recreation of a user worktree.
- Cleanup distinguishes the user-owned plan home from owned worker/check
  resources. Keep the base directory, branch, PR association and local files.
  Remove only eligible native child/check resources through existing non-forced
  ownership, containment and quiescence checks. Ephemeral worktree removal must
  not erase graph edges, exact session/source/resource identities, resulting
  artifacts/landing ranges or retained pinned review sources.
- Trunk plans and existing recorded attempts remain compatible. Do not relocate
  running work, rewrite old proofs or infer a new home for old plans from an
  arbitrary recent session.

Native worker/check worktrees still use the canonical repository's existing
native worktree parent and returned authoritative paths. A logical child of a
plan home does not justify moving that parent or making the user base disposable.

### Concurrent feature homes and legacy trunk

Distinct physical feature-base worktrees with independent branch/targets are
eligible concurrently, including matching relative edit paths and shared-mode
execution. Keep one repository core, settings/admission authority and scheduler.
Honor every configured global, project and stable branch-root ceiling through
the [hierarchical capacity feature](delegated-capacity-settings-20261128.md).
Preserve this project's current choice of three until changed; it is not a
hardcoded maximum. Do not allocate another scheduler or independent pool per PR.

Use one plan-home/target-aware conflict decision throughout admission and
resumption. Execution identity must work on PR-less feature branches and remain
stable when PR metadata is later attached. PR numbers/URLs are not resource
identity; neither are unvalidated raw directory strings or an arbitrary current
session. The same physical shared checkout remains single-writer, including
path aliases. Preserve existing overlapping-scope and dependency rules within
the same target and useful disjoint isolated-worker parallelism. Serialize
integration to one branch, not all branches. Explicit cross-plan dependencies
remain effective; equal relative paths on unrelated targets create no dependency.

Apply that same decision to:

- candidate selection and durable attempt/adoption reservations;
- fresh dispatch, prompt preparation/admission, continuation, retained repair,
  startup recovery and priority among competing unsent preparations;
- scope amendments and descendant-adoption preparation, atomic reservation and
  execution revalidation;
- Tasks eligibility, blockers, queue-review explanations, reservation digests
  and refresh/invalidation when homes or reservations change;
- integration and cleanup/resource ownership, without changing XState workflow
  authority or permitting one plan to retire another's resources.

A selector-only partition is incomplete: later project-wide checks can still
deny execution, and the separate Tasks projection can disagree with admission.
Keep existing legacy no-home plans in their established trunk domain; do not
weaken their single-checkout protection or delete existing scheduling assertions.

### Native PR association and progressing plan comparisons

Research the actual host and connected integration for an existing native
session/branch-to-PR association before selecting a fallback. Preserve native PR
metadata and reuse its supported lookup/link if present. Persist only the
linkage needed from task → selected plan/base session → plan home → existing
integration target. Do not copy independent editable PR fields into every task
or session or introduce a competing PR authority.

Pinned SDK 2.3 has VCS get/base/status/branch-list/diff, including branch diff
with an explicit base. Inspected session declarations have extensible metadata
but do not establish a dedicated session-to-PR API. The driver's inspected
2.4.1 session/VCS/git/header sources and a ComposerPill `openPulls` example do
not establish an implemented PR service either. These are evidence limits, not
proof that no host integration exists. Read-only actual-host/connected-integration
research must supply that distinction.

Actual-host read-only research observed OpenCode 2.4.1: its live OpenAPI has
178 operations and no GitHub/PR operation. The connected GitHub Copilot plugin
provides models/OAuth, not PR lookup; this location has no MCP integration.
Current-session metadata contained only LAZERS keys, not PR linkage. Read-only
`gh pr view` on main found no PR, which does not establish anything about other
feature branches. No credentials were resolved or configuration changed.
Use supported read-only discovery on the relevant plan-base checkout, such as
`gh pr view`, when no native association is present; keep the selected target
authoritative and preserve any native metadata that does exist. Recheck the
actual capability at use time rather than claiming all host versions lack it.

Extend the existing comparison and integration-target flows:

- A task can resolve its associated PR/branch through its selected plan and base
  session/home. Use one association resolver for Changes and review tools.
- Task scope stays about the selected task. Full plan/PR scope includes the
  complete feature branch range, including other plan tasks and actual Architect
  conflict resolutions, while the plan is still progressing.
- A bound plan/PR comparison must not require `plan.artifact` or substitute
  `body.baseCommit → plan.artifact` for the actual selected branch range.
  Retain a synthetic combined-worker preview only as a distinct source where
  appropriate, never as a claim about the PR branch.
- Use evidenced native/selected PR base and observed feature-branch head.
  Do not guess main. Distinguish local branch observations from remote published
  PR observations when both are present; worker-only unmerged commits/files
  must not appear as already on the PR branch.
- Pin resolved base/head/source identity and preserve old comparison links,
  source content and conservative task attribution. Resolving a newer branch
  observation must not rewrite an earlier pinned comparison.
- Reconcile changed native PR identity/base/head through the existing guarded
  target controls, preserving native metadata and historical evidence.

LZ-298 consumes this producer after LZ-290: compact
branch/PR identity with a working PR link, explicit task versus full plan/PR
scope, and separate worker-only sources. LZ-290 retains existing landed-target,
stored-reopen, discussion, symbol and navigation obligations without waiting for
this backend. The follow-up waits for this producer's integrated contract and
LZ-290; serialize UI writers and preserve LZ-291's current repair.

### Current source findings

Relocated in the checkout before tasking:

| Source                                                                                              | Missing boundary                                                                                                                                |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/runner/schema.ts:71-118`                                                                       | Plan has base commit/mode, no durable base-worktree binding.                                                                                    |
| `src/runner/runtime.ts:754-755`                                                                     | Runtime directory is repository identity's project directory.                                                                                   |
| `src/runner/dispatch.ts:99-108,350-377`                                                             | Shared independent dispatch uses canonical HEAD/directory; isolated roots use input base commit.                                                |
| `src/runner/integration/task-prerequisites.ts:19-77`                                                | Managed dependencies already prove the selected target; reuse this authority.                                                                   |
| `src/runner/architect-ownership.ts:89-120,168-179`                                                  | Fresh continuation defaults to and validates canonical directory.                                                                               |
| `src/planning/tasking.ts:117-150`; `src/runner/tools.ts:12-40`                                      | Stored-plan and direct submission entrypoints must carry the actual creator workspace.                                                          |
| `src/tools.ts:96-109`                                                                               | Task workspace provenance is recorded, but does not bind plan routing.                                                                          |
| `src/runner/native.ts:736-745`; `src/runner/workspace-location.ts:4-11`                             | Existing native child-worktree creation/root policy should remain.                                                                              |
| `src/runner/integration/record.ts`; `src/runner/worktree-cleanup.ts`                                | Existing target/lineage/proof/cleanup consumers need the per-plan binding, not a parallel authority.                                            |
| `src/code-review/comparisons/selection.ts:194-213,361-383`                                          | `planComparison()` requires `plan.artifact` and returns `body.baseCommit → plan.artifact`, not a progressing actual PR branch range.            |
| `src/code-review/integrations/contract.ts:5-28`; `src/code-review/integrations/rpc.ts`              | Existing target/PR association and pinned landed-comparison contracts are reuse points, not separate task/session PR stores.                    |
| `src/runner/scheduling-selection.ts:3-12,34-83`; `plan-step.ts:491-538,616-630`                     | Reservations/candidates lack home identity; project-wide shared/scope filtering and queue reasons need the common conflict decision.            |
| `src/runner/dispatch.ts:496-535`; `src/runner/commands-scope.ts:80-87`                              | Prompt/resume and scope-amendment checks independently compare project-wide writers/adoptions.                                                  |
| `src/runner/adoption-preparation.ts:285-295`; `adoption-execution.ts:158-179`; `store.ts:4713-4737` | Adoption has both preparation/revalidation and atomic reservation checks; changing the selector alone leaves these blocked.                     |
| `src/runner/store.ts:3688-3700`; `src/tasks/schedule/refresh.ts:105-136`; `status.ts:84-108`        | Runtime and Tasks separately construct reservations and test conflicts; include identity in derived facts/digests and keep blockers consistent. |

Operator-reported baseline: `bun test --timeout 120000
src/runner/integration/target.test.ts` passed six tests/116 assertions. Those
branch-ref tests are not evidence for two actual PR base worktrees with restart.
No new execution or probe result is claimed by this plan.

### Verification

Use owned fixtures with two actual native/Git base worktrees on distinct feature
branches, different marker content and existing-PR metadata. Treat them as
user-owned bases, not attempt cleanup resources. Exercise public submission and
scheduling with shared and isolated attempts, successive dependency landings,
combined checks and fresh runtime/Architect recovery after closing/reopening
durable state.

The regressions must fail if A uses canonical main or B's home, if recovery
returns to canonical main, if project settings split per home, or if cleanup
removes either base. Keep main and both external PRs unmerged; verify local base
files survive. Use deterministic native transports/owned native fixture helpers
where possible; no additional Desktop profile, real PR creation or live user
preference mutation is needed.

Also probe a progressing plan before any combined artifact exists: land task A
on its feature branch, keep task B's marker only in a worker child, and add an
Architect resolution on the base branch. Task scope shows A; plan/PR scope
shows the complete actual selected branch range and resolution, not B's
unmerged marker. Repeat after another landing and evidenced PR base/head
change; old pinned links still reopen their original sources. Exercise native
association reuse when available and a supported, explicitly documented
unavailable/fallback case when it is not.

Extend these owned fixtures through actual public admission and dispatch with
feature-home plans A/B and a legacy trunk plan, not only the pure selector.
Matching relative A/B scopes may run together; a shared A checkout does not
reserve B or the entire repository. A shared physical checkout/path alias and
same-target overlapping scopes still serialize; disjoint trunk work retains
today's policy. Include an unpublished feature branch and attach PR metadata
later without changing execution identity. Fill configured project capacity
with workers/helpers across branches and show that an additional execution
waits. Include the current three-slot case without hardcoding product policy.

Hold, finish, recover, amend scope, adopt and clean A while B/trunk remain
correctly routed and eligible; exercise prompt admission after selection and
after restart, not merely reservation creation. Compare actual admission with
Task eligibility/blocker reasons. Preserve exact source/landing lineage and
user-owned bases. Keep legacy scheduling/continuation/integration/cleanup
assertions and run `bun test src/runner/scheduling-selection.test.ts
src/runner/runtime-scope.test.ts src/runner/adopted-descendant.test.ts
src/runner/runtime-continuation.test.ts src/runner/runtime-dependencies.test.ts
src/runner/runtime-cleanup.test.ts src/runner/scheduler-coordinator.test.ts
src/tasks/schedule/` alongside the authored native plan-home suite.

Include two plans sharing one target and independent plans on another target.
After successive landings and a dependency becoming valid, start a new attempt
and prove its baseline includes the evidenced target/dependency result, not
just the origin commit. Origin history must remain unchanged as the selected
target and observed head advance. Restart and remove eligible ephemeral child
worktrees; task/dependency, attempt/session/resource, source/artifact/landing
edges and old pinned review links remain readable while user bases survive.
Cover old trunk plans and current live attempts without migrating their
recorded paths or rewriting their source/landing history.

Run `bun run verify`, focused new plan-workspace/public-entrypoint tests,
existing target/proof/dependency/cleanup/continuation regressions and
`bun run build:server`. Publish the actual binding/control symbols and native
probe observations in `design/plan-workspaces/`.

## Integration order and overlap

LZ-299, the linked hierarchical-capacity producer, consumes this feature's stable root
identity and graph through existing settings/admission, then feeds reserved
Settings UI. Publish the real root identity contract; do not build a second
limiter here or make root identity depend on an optional PR number.

One coherent systems task owns binding producers, routing/recovery consumers
and regressions. Reuse the existing canonical settings and agent adapters.
Project setup summaries and prompt supplements are not prerequisites for plan-home
binding; coordinate actual runner/core write conflicts without waiting for the
entire Settings plan. The external Settings UI need not finish first. Only the progressing Plan/PR follow-up requires this producer;
the independent reading presentation and existing semantic/discussion consumers
can deliver first. Preserve normal scheduling and all active workers.

Existing Changes structural/discussion/symbol/consumer work continues alongside
the authorized [reading pass](changes-reading-pass-20261128.md): host themes,
real semantic content, importance order and unchanged-code dimming. Its delivery
graph preserves one active UI writer and avoids unrelated backend prerequisites.
