# LAZERS roadmap

LAZERS builds itself through OpenCode Desktop. The goal is accepted software
changes with clear intent, efficient execution and little manual intervention.

## Integration-target continuation — 2026-11-28

The [Radar session-delivery repair LZ-300](../.agents/plans/radar-session-delivery-20261128.md)
is integrated and observed in the regular Desktop: active sessions materialize,
current tools appear, and Flow shows activity. Reload interrupted some in-flight
reads before sessions resumed successfully; it was not interruption-free.
See [the integration observation](reviews/radar-session-delivery/implementation.md).

**LZ-301** is the coherent [stream-window and recovery correction](reviews/stream-cursors-20261128/review.md):
reuse the six supplied regressions and shared source/client authorities to fix
reverse-scroll range drift, edge filling, resize and stale/repeated recovery.
Preserve keyed viewport anchors; do not add consumer pagination or new gates.

**LZ-302** is the first bounded Auditor remediation from the broader repository
simplification request: follow the [researched native-event decision](reviews/native-event-subscriptions-20261128.md)
to use one shared type-filtered subscription per type set with live handover and
gap resync, then remove obsolete pair/every-copy selection and probe-only state.
It waits for compatible scope/capacity without blocking LZ-301 or current
integration. The observed 14 subscriptions across four hubs is a baseline;
four is a proposed topology, not measured CPU improvement. Existing Changes,
Settings and PR/trunk work remains intact.

Extend the existing shared feature-target authority with a
[durable per-plan PR worktree home](../.agents/plans/feature-pr-plan-home-20261128.md).
The user's existing feature worktree/branch and external PR are the plan's
execution/integration home; native parallel workers land there, not implicitly
in main. Multiple PR homes share repository identity/settings and normal
scheduling. Persist that binding through dispatch, checks, integration and
Architect restart/recovery; preserve user-owned bases during child cleanup.
Branch-ref lineage tests alone do not prove this workflow.

LZ-296 includes concurrent plan-home conflict domains: independent physical
feature worktrees/branches may execute matching relative paths together,
including before publishing a PR. Reuse one admission authority for tunable
global, project and stable-root ceilings over delegated workers/helpers; preserve
the current project choice of three until changed, not a hardcoded maximum.
The [capacity Settings producer LZ-299](../.agents/plans/delegated-capacity-settings-20261128.md)
consumes LZ-296 root identity and feeds reserved Opus LZ-295 without holding
independent Changes work. The same physical shared checkout and
same-target conflicting scopes remain serialized; disjoint trunk parallelism
and explicit dependencies are preserved. Reuse the conflict decision across
selection, prompt/recovery, scope/adoption and Tasks blocker projections, not
only the selector. Integration serializes per branch, not across unrelated PRs.

The model is a graph, not a worktree tree: preserve immutable plan origin
(session/worktree/branch/start revision) separately from selected execution
home/target and observed head. Tasks keep plan/dependency edges; attempts keep
exact session/source/native-resource/artifact/landing links after ephemeral
cleanup. Several plans may share a target. New attempts inherit valid
dependency/target baselines rather than always the origin commit. Extend the
existing runner/target/lineage/XState records, not a new graph database.

Research/reuse an actual native or connected-integration PR association before
selecting a fallback. Changes and review tools resolve task → plan/base session
→ existing target without independent PR fields on every task/session. Full
plan/PR scope reads the actual selected branch range while work progresses,
including Architect resolutions; task scope stays task-specific and unmerged
worker work remains distinct. Preserve pinned comparisons and reconcile
evidenced native PR/base/head changes through existing controls. LZ-296 owns
the producer; LZ-298 after LZ-290 consumes that contract.

**LZ-296** is one coherent systems feature, reusing target/native-worktree/state-machine
flows after the native Settings producers. Current Settings and Changes work
continues; the external Opus Settings UI reservation remains separate.

The [authorized Changes reading pass](../.agents/plans/changes-reading-pass-20261128.md)
delivers host themes, populated real semantics, importance-ordered rendered
files/navigation and readable unchanged-code dimming. Presentation follows
LZ-291 as LZ-297; LZ-289 and LZ-290 retain real symbol/discussion/landed-target production
and consumption. Only the later progressing Plan/PR consumer waits for LZ-296,
not the independent presentation work. Serialize UI writers; preserve native
Review and the external Settings Opus reservation.

## Current delivery front — 2026-11-09

Native runtime state is authoritative. Source integration, live product behavior,
acceptance and cleanup are separate facts. Urgent cleanup comes first: LZ-185 →
LZ-154 → explicit SAME-worker LZ-182 correction and feature integration. The full
Models/Tasks/Trajectory/Radar roadmap remains required, with independent work
under normal admission; cancellation is not source integration or rejection.

LZ-154's Models/Tasks links were artificial coordination dependencies and are
replaced by its actual producers LZ-185/LZ-199/LZ-195. LZ-189 retains genuine
retained-source prerequisites. After Tasks lands, LZ-200 and LZ-189 can progress;
LZ-196 consumes LZ-154/LZ-195/LZ-199, and LZ-192 consumes LZ-196/LZ-182/LZ-200.

The cancelled-prerequisite silent wait is a producer/consumer gap, not grounds to
bypass integration proof: runtime returns on absent cross-plan source proof but
the public execution projection reports only intra-plan waits. Extend existing
LZ-200 canonical selection/wait facts with prerequisite identity and cancelled/
failed/held state; LZ-196 delivers a deduplicated current-owner follow-up, and
LZ-192 exposes the reason and owner action. Keep intentional cleanup deferral
visible, clear waits only on genuine state/source changes, and never automatically
redispatch cancelled workers. Cover public task/inspection/Tasks entrypoints,
restart and dependency changes without reads mutating lifecycle. This correction
is planned, not implemented.

| Lane                         | Current work                                                                                                                                                                                                                  | Remaining boundary                                                                                                                                                                       |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Models                       | LZ-172 is accepted and integrated at native plan version138. Worker0233df0 and the consumer-copy cleanup landed in main c94debf; actual Desktop/Terra review and interaction checks passed. Both owned checkouts are removed. | Continue broader pricing/persona/metrics roadmap and residual read-latency/performance work; the scoped LZ-172 correction is complete.                                                   |
| Tasks                        | LZ-182 is temporarily cancelled for cleanup; original worker, source and Architect composition are preserved, not integrated.                                                                                                 | After LZ-185/LZ-154, explicitly continue the same attempt for continuation-admission and >100-reservation read fixes; Architect composes, reviews, qualifies and integrates.             |
| Trajectory                   | Current-market valuation was observed on LZ-137. LZ-131 has retained timestamp/replay work; its historical failed attempt remains recorded.                                                                                   | Complete retained repair/integration and observe Unix lifecycle endpoints, duplicate correction and historical/live navigation.                                                          |
| Retained recovery            | LZ-178 has an accepted attempt but its plan is blocked on the original173 live acceptance. LZ-173 retains accepted work in a running plan.                                                                                    | Finish the original173 recovery walkthrough and disposition through native controls; retain useful work and history.                                                                     |
| Verification and metrics     | LZ-199 is the integrated LZ-181 completion contract; the original failed LZ-181 worker remains stopped and preserved. LZ-183 remains planned.                                                                                 | Deliver remaining managed valuation and genuine failure/correction/reprobe walkthroughs; do not replay completed activation checks because a final receipt was lost.                     |
| Native inference             | 4cf173b repairs a reproduced reconnect dead end. Local chat and d1 decision calls succeeded after activation; inference switches and idle setting were preserved.                                                             | Preserve working inference during integration. Whole-product freeze, CPU and battery acceptance remain open.                                                                             |
| Architect continuity         | Advice tools and durable continuation foundations are integrated.                                                                                                                                                             | Remaining ownership, stale-observation and renewal repairs; old historical holds must be reconciled through product tools without Root SQL mutations.                                    |
| Performance                  | Integrated Astra optimizations and measured bounded improvements remain available.                                                                                                                                            | Residual service/renderer/GPU CPU and battery behavior remain open; no overall performance success claim.                                                                                |
| Radar                        | LZ-184 source landed in main bd2896d. Quality,206tests/1747assertions and GUI build passed. Actual Desktop shows both workers, tool durations/file targets, history pagination, scope switching and keyboard divider control. | Finish remaining narrow/short geometry, scroll, reconnect/reset and run-long interaction checks. Plan live acceptance is still open. See reviews/radar-live-integration-gap-20261109.md. |
| Remote source research       | LZ-193 Luna Max worker is implementing one-call compressed repository snapshots. Quality and22tests/178assertions passed; arbitrary count gates were removed from the draft.                                                  | Complete actual upstream probe, behavior review, integration and cleanup; no delivered-tool claim yet.                                                                                   |
| Recovery / handoff / release | Existing foundations and original qualification chain remain in scope.                                                                                                                                                        | Complete proactive recovery, reviewed handoff disposition, two real implementer verification walkthroughs, audio follow-through and package/install/upgrade/cross-machine verification.  |

LZ-185 owns automatic stale-activity reconciliation and cleanup convergence after
integration/cancellation/restart; manually reclaimed worktrees are not proof of
that repair. LZ-195 is integrated as `59b9578` with honest unavailable/disabled
handoff finalization. LZ-201/LZ-164 are integrated and actually paged existing
retained history without changing lifecycle. LZ-200's single project limit of 3
across implementers, Auditors and research/review helpers (Architect excluded)
remains unimplemented.

Current identities, controls and observations are in the
[handoff](../.agents/docs/handoff.md). The latest Models
[connected review and completion record](reviews/lz172-023-connected-review-20261107.md)
contains actual narrow/wide screenshots, theme/font/keyboard/scroll/Refresh/empty
observations and the native integration result. Canonical GUI is loaded; no
Models preview checkout remains. Architect coordinates routine activation without
stopping healthy workers. The external driver follows the human-developer role
in AGENTS.md. All six inference flags remain enabled and idle unload remains
Never. Residual CPU/battery behavior and the separately recorded hot-update
loading occurrence remain open.

Historical Astra/Root global holds are obsolete. Preserve native permissions,
actual resource isolation, current owners and truthful acceptance boundaries.

Detailed held slice boundaries and user-resolved Radar choices are in
[Tasks/Radar held increments](../.agents/docs/evidence/tasks-radar-held-slices-20261104.md).
Independent nonoverlapping work may execute under ordinary runtime admission;
blocked lanes are not a global development freeze. Architect coordinates source
activation when watched generations or native observations can be affected;
ask the human only for material decisions or required authorization.

### Task-attached research and implementation advice

**Delivered: LZ132/137.** Architect can attach concise research, source findings,
pitfalls and optional deeper references/mini-skills to an existing task. Both
structured task and readable instruction getters return the effective advice.
Append-only provenance/replay/conflict handling preserves the task’s goal,
acceptance, authority and history. Skills stay progressive suggestions.

Actual native attachment, exact retry and both getter readbacks passed; integration
and non-forced cleanup are complete. Availability is not a claim that a worker
consumed the advice. See [native qualification](../.agents/docs/evidence/task132-native-qualified-20261105.md).
H5’s handoff correction/disposition consumer remains separate unfinished work.

## 1. Tasks, Radar and Trajectory

Tasks needs explicit state filtering alongside Session/Project scope, including
completed, failed and cancelled work. Old tasks should open their own trajectories
with their recorded attempts. Keep the focused Linear-inspired list, grouping,
dependencies and compact task references.
Distinguish current work, attention and next eligible work using the runtime's
actual priority, dependency and reservation decisions.

Radar is the realtime system/agent monitor: each session's task, actual model and
effort, current tools, file read/edit activity, durations/results, trajectory health,
scheduler state and observed message/data flow. Lead with compact live activity;
keep architecture/state-machine maps as diagnostics. Tasks owns the work queue.
Show LAZERS-managed sessions by default, with optional other sessions inside the
selected scope. Keep selected details below the activity view, native theme/fonts
and stable focus. Use small live summaries/deltas with history fetched separately.
The [Astra review](reviews/astra-radar-perf-20261104.md) guides the next mockups.

Trajectory history should remain usable while live events arrive. Existing
lifecycle, trajectory privacy and renderer responsiveness defects remain open;
local inference stays enabled. Current findings are in the delivery audit.

### Proportional performance continuation

Reuse [Astra's measured repair](reviews/astra-performance-repair-20261104.md):
identical98-row outbox results with actual query median390.34→4.74ms, live
attribution2853→37outbox samples and warm same-PID service CPU17.61% versus46.36%.
These bounded windows do not establish battery-life or whole-product performance.
All six inference flags and Never unload remain unchanged.

Continue performance work inside the existing runtime and Radar lanes. Reconcile
LZ-129's retained producer work and reviewed defects before adding another producer.
Use small live summaries/deltas; fetch selected history separately. Measure actual
source work, native calls, response bytes and elapsed time, rather than adding a
row cap or hiding unknown coverage.

Astra's residual-performance findings are review input, not an assertion that an
Astra agent is still running or that an old reservation is current. Use runtime
ownership and reservations to assign the remaining increments. Do not duplicate
Tasks ordering/eligibility work or build a second scheduling oracle in the UI.

Optimize repeated prerequisite and session/attempt reads where measurement shows
cost. Preserve correct dispatch, verification and finalization under changes,
cancellation and reopen. Qualify changes at a coordinated native boundary with a
comparable workload; temporary diagnostic captures need not become product APIs.
Architect owns coordinated activation. Provider interruption, source landing and old
status prose do not establish acceptance or justify discarding retained work.

### Proactive worker recovery

Add the reliability lane defined in [proactive worker recovery](proactive-worker-recovery.md)
alongside the existing panel and lifecycle work. Deterministic incremental rules
retain evidence of possible struggle and notify the current Architect without
interrupting the worker. Architect can let it cook, schedule durable follow-up,
or check in; investigate and steer the same worker; then reassess new evidence.
Continued struggle exposes a safe handoff/reconciliation decision, followed by
finishing scoped work or creating linked remaining tasks. Preserve identities,
dirty work, history, authorization and ordinary verification throughout.

Measure observation and intervention overhead, messages/wakes, attributable effort
and outcomes, including unsuccessful recovery and explicit unknowns. Distinguish
implemented behavior, fixture proof, native-observed branches and still-unproven
recovery; delivery or passing tests alone does not establish recovery. Reuse the
existing scheduler, notification and inspection paths, with optional progressively
loaded diagnosis/steering skills rather than another supervisor service or
mandatory prompt expansion. Serialize actual write conflicts without stranding
independent roadmap work or waiving its native gates.

### Implementer-owned live product verification

Deliver [live product verification](live-product-verification.md) alongside
recovery. Establish a usable full OpenCode Desktop instance containing the actual
candidate, with worker-qualified interaction tools, owned resources and a
discoverable project runbook. Existing-instance reuse may help, but does not replace
the full-instance launch requirement. Installed 2.2.5 has a test-root hook;
profile separation is source-supported, service isolation and worker operation
still require a controlled native trial. The user authorized that trial, including
recording and restoring protocol-handler state. Do not copy driver credentials.
Coordinate canonical GUI activation with the driving thread; no profiler arming.

Runtime must enforce automated checks → live probe → acceptance, with durable
probe runs separate from implementation attempts. Preserve historical contracts
as legacy, not retroactive passes. New contracts declare required scenarios or an
Architect-authored not-applicable reason. Bind evidence to the relevant candidate,
procedure, inputs and environment; retain existing human gates. Classify product
failure separately from environment, permission, resource and cleanup blockage.
Reprobe should preserve the worker where appropriate, not spend a repair merely
because setup was blocked.

Runtime must register owned resources before creation, retain bounded evidence,
and automatically perform idempotent teardown on success, failure and cancellation.
Reconcile interrupted setup/teardown after restart and retain actual cleanup
receipts, not model assertions. Keep uncertain/dirty resources unavailable until
positively reconciled; lease expiry is not quiescence. Unresolved cleanup does
not invalidate behavior evidence, block review/integration of valid code, or
trigger product reprobe or implementation repair. Do not report whole-delivery
cleanup complete until owned resources are reconciled. Combined candidates need
their own relevant probe evidence.

Package a concise progressively loaded product-verification skill and platform
references so native workers can actually discover and use them. Reuse existing
OpenCode/browser capabilities; web and React Native guidance must not imply
unobserved adapter support. Skills supply procedure, not acceptance authority.

Completion requires at least two real implementer probe executions, including a
product failure or honestly labelled environment blockage corrected and reprobed,
with final-candidate observations and confirmed cleanup. Count probe runs, not
replacement workers. Measure setup, waiting, interaction, repair, cleanup and
driver assistance with attributable usage and explicit unknowns. Source, fixture
tests, installed tooling and screenshots alone do not complete this lane.

### Delivery order for recovery and verification

These are increment boundaries, not claims of accepted work. Higher
priority dispatches first when dependencies and actual write reservations permit.
Use separate plans with integrated prerequisites where baselines must advance;
do not accumulate dependent work on stale runner source. Keep LZ-28, LZ-34,
LZ-36, LZ-39, LZ-46 and LZ-48 identities, candidates and pending gates intact.

| Slice                                               | Priority | Prerequisite                                    | Independently verifiable outcome                                                                                                                                                                                                                |
| --------------------------------------------------- | -------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1: modification journal                            | 25       | None; new recovery module only                  | Durable minimal insert/update facts, bounded consumption, atomic caller cursor/result transactions and explicit legacy coverage.                                                                                                                |
| V1: full-instance qualification                     | 25       | Controlled-trial authorization                  | Candidate-specific launch/acquisition tools and initial project runbook; an actual admitted worker proves tool access, isolated app/service identity, behavioral activation and owned teardown. Missing capability remains a concrete blockage. |
| R2: producer integration and deterministic concerns | 20       | R1 and reviewed LZ-28 baseline                  | Progress/journal mutations commit together; versioned repeated-failure rules survive reopening and exclude healthy work/provider or environment waits.                                                                                          |
| V2: probe definitions and receipts                  | 20       | Reviewed task-contract baseline                 | Versioned required/N/A definitions, assertion-linked candidate-bound receipts, producer provenance and unchanged historical parsing/idempotency. No launch or scheduling claim.                                                                 |
| V3: resource and fixture lifecycle                  | 20       | V2; V1 target-identity findings                 | Automatic idempotent owned registration/teardown, durable intents and receipts, restart reconciliation and exclusive resource identity. Unresolved cleanup blocks dirty reuse, not behavior review/integration.                                 |
| R3: notifications and dispositions                  | 20       | R2 and reviewed renewal ownership               | Evidence reaches the current Architect; cook, durable follow-up and check-in decisions are fenced, replay-safe and separate from execution state.                                                                                               |
| R4: check-in, steering and reassessment             | 20       | R3                                              | Same-worker guidance/response association, new-evidence reassessment and bounded escalation; admission, consumption and response stay distinct.                                                                                                 |
| V4: task probe scheduling                           | 20       | V2, V3 and reviewed LZ-28 idle/renewal behavior | Checks precede same-worker probes; current evidence gates acceptance; blocked setup spends no implementation repair and duplicate ticks cannot repeat uncertain setup.                                                                          |
| R5: safe handoff and linked remaining work          | 15       | R4                                              | Durable handoff, missing-response reconciliation and actual writer/background quiescence preserve partial work before another writer acquires scope.                                                                                            |
| R6: authorized recovery writer                      | 15       | R5                                              | Validated Architect command under existing user authorization creates a tracked recovery-writer record retaining original task/acceptance/history; exclusive ownership and ordinary artifact checks remain mandatory.                           |
| V5: combined probes and finalization                | 15       | V4                                              | Combined artifact invalidation, final-code checks after executable fixture removal, cancellation cleanup and separate product/teardown/worktree outcomes.                                                                                       |
| V6: probe/recovery projection and measurement       | 15       | V4, R2–R4 and reviewed Radar read baseline      | Classified probe facts feed the same recovery lane, existing inspection and attributable phase/assistance measurements without duplicate usage accounting.                                                                                      |
| K1: packaged progressive skills and runbook         | 15       | V1, stable V4 tools and R4                      | Native discovery/loading of product-verification and focused diagnosis/steering guidance; usable platform references, no mandatory prompt expansion.                                                                                            |
| N1: native walkthrough and closure                  | 10       | Integrated R4–R6, V5–V6 and K1                  | Two real implementer executions with correction/reprobe, native recovery/reassessment evidence, final integrated smoke, reviewed checks and confirmed owned cleanup. Unobserved branches remain explicit.                                       |

The executable front of this sequence is R1 **LZ-49** (plan
`59987993-9ec5-4f75-99cc-2a68f08e2b58`), V1 **LZ-50** (plan
`b76de1a5-4c2b-423e-8867-0afa7e704c07`) and module-only V2 **LZ-51** (plan
`1cf7467a-398f-4936-b5db-b541e749f39e`). All use isolated workspaces. V2 exposes
no new authoring contract until V4 can enforce it; it does not retrofit active
tasks. Remaining rows require their own reviewed specifications and admitted plans.

LZ-52 (`907c6403-6f46-465b-83c7-79cf39e92b35`) supplements R1 before producer
activation: exact stored-page correspondence and late-project coverage must not
skip captured facts. LZ-53 (`f4b36a89-917f-4eb4-94a4-8f05b7649766`) corrects the
observed targeted-index permission fan-out, preserving real authorization; focused
totals count authorized selected matches. Neither replaces an existing worker.

R1 source (LZ-49/52 plus Root's prefix/sparse-page corrections) is integrated in
`e18b826`; V2 source (LZ-51 plus Root's cleanup-separation correction) is also
integrated. Their module-only plans completed normal owned-worktree cleanup.
These landings do not establish native producer activation, full-instance
qualification or V3's automatic resource lifecycle; LZ-50's original trial and
all later recovery/verification lanes remain applicable.

Combined-probe ownership must be an explicit authorized continuation/assignment,
not another implementation attempt fabricated for counting. Establish its narrow
receipt authority before V5 dispatch. Environment generations change on relevant
candidate/procedure/configuration/target or ownership changes; uncertain external
effects require positive identity/readback reconciliation, not timeout-based reuse.
Worker-reported results remain provenance-bearing claims until required tool
observations and any explicit Architect judgment are satisfied.
Procedure/input/environment freshness uses runtime-owned durable revision,
generation or record identities—not implementer hashing or invented evidence
digests. Internal canonical idempotency fingerprints and Git candidate identity
remain valid. Receipt invalidation must be mechanical and testable.

#### Source-attached recovery handoffs

Fold the [handoff and clarification contract](recovery-handoff-contract.md) into
R3–R6 and the existing live walkthroughs. Running LZ-49/50/51 contracts remain
unchanged; new work is additive and linked. Submission is never completion,
acceptance, proof of stopping, or authority to alter the source task.

| Slice                                        | Prerequisite                                           | Outcome                                                                                                                                                                                                                                                         |
| -------------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H1: shared review policy                     | Reviewed task-hardening source                         | Reuse one three-total-round engine for tasks and handoffs, with subject-specific fixed checks, focused correction, non-regression, replay/interruption and retained concerns. Preserve existing task behavior and records.                                      |
| H2: durable handoff domain                   | Current SQLite/task ownership interfaces               | Source-request/task/attempt-bound drafts, immutable versions, review reservations/history, concerns, final reports and append-only Architect dispositions; bounded reads survive session/workspace removal.                                                     |
| H3: assigned-worker tools and requests       | H1, H2 and delivered R3/R4 request/delivery interfaces | Runtime records and sends identified requests; `lz-verify-handoff` reviews structured input, and `lz-submit-handoff` atomically attaches the exact report/history and queues notification. Permission/ownership/structure precede inference.                    |
| H4: stopped-worker report-only collection    | H3                                                     | Narrow request-bound tools/reads in the retained session, without shell/edit/Code Mode escape or resumed implementation authority. Missing response and unknown quiescence remain explicit.                                                                     |
| H5: Architect correction and actual delivery | H3 and delivered R4/R5 continuation/handoff interfaces | Evidence-backed disposition and material human decisions persist separately from task retirement; current correction reaches continuing/replacement workers through actual readable instructions/context, including concrete automatic-repair failure receipts. |

H1/H2 can proceed independently of runner integration. H3–H5 serialize with real
runner reservations and depend on implemented interfaces, not roadmap labels.
Bind reviews to the relevant effective source contract, exact draft/evidence and
check definitions without invalidating on unrelated plan-version increments.
Preserve original intent/decision references when available; mark missing original
request text unknown rather than reconstructing it from the task objective.

The existing walkthroughs must demonstrate request → enabled hardening → DB
attachment → Architect disposition → actual downstream correction retrieval →
subsequent checked/probed behavior. Disabled/unavailable review remains honest and
recoverable, but cannot substitute for a working enabled path. Correct the
location-plugin forwarding/discovery blocker through supported connection APIs;
do not rotate/copy credentials or restart the healthy driver to mask it. Retain
the observed 9,930 ms Tasks query and 5,000 ms poll failure path without attributing
RPC latency or device/ownership failure prematurely. No profiler arming, arbitrary
timeout increase, or weaker ownership checks is authorized.

#### Verification reservations and safe writer release

Observed LZ-28/LZ-36 friction is a design input, not authorization to bypass
reservations. Current admission conservatively treats preparing/running/verifying
attempts as full-scope occupants. A missing human gate therefore retains broad
code scope even when no implementation turn is active. Git commits are immutable,
but their checkouts, ignored build outputs and external processes are not;
session idle or interruption acknowledgement alone cannot prove writer quiescence.

V3 first distinguishes actual external UI/service/profile/fixture resources with
durable conflict identities and ownership generations, without relaxing existing
code admission. Aliases and different projects must not acquire the same actual
resource independently. Separate uncoordinated databases/services cannot claim
global exclusivity; expose unsupported coordination as blockage.

V4 should add an opt-in isolated write-ownership → candidate-verification →
write-reacquisition protocol only for a qualified boundary. Before releasing broad
implementation scope, preserve the exact scoped candidate, reconcile pending
write-capable effects/background work, establish safe isolation or quiescence,
and prevent subsequent source writes without reacquisition. Retain ownership of
the candidate execution workspace and mutable product/fixtures. Unknown/legacy
attempts and shared checkouts keep conservative protection; isolated worktrees
alone do not establish release safety. If the host cannot establish the required
boundary, report that limitation rather than promising reduced contention.

Repairs and executable fixture changes must reacquire code/checkout ownership
before an edit-capable turn, through the same conflict predicate used for fresh
dispatch, resume and scope amendment. Preserve the same worker and request/run
generation, invalidate affected checks/probes, and never spend an implementation
repair on environment waits. Test competing isolated writers, busy/background or
uncertain owners, blocked repair reacquisition, shared-checkout serialization,
cross-project resource aliases, crash/replay and cancellation cleanup. Existing
candidate-bound receipt selection remains required. CANCEL/RESUME is not the new
verification-phase protocol.

## 2. Personas, models and measurement

Each task carries a persona/agent. Start with UI, Systems and Small task/refactoring
implementors. The persona stays with the task; model/effort is resolved at dispatch
from a live hierarchy of shared defaults and project/task overrides. Running
attempts retain their chosen route and history. Future selection rules can use
observed performance, prices, promotions and other user criteria.
Architect idle-renewal timing should account for provider/model cache policy
and explicit overrides; unknown retention stays explicit rather than inferred
from a cache price or promised as a cache hit.

A Models panel edits these mappings and shows a model database combining native
OpenCode/Go metadata, OpenRouter prices/benchmarks and our observed results. Show
tables and Pareto comparisons by task class/persona, including tokens, cost,
acceptance, rework, elapsed time and sample size. Distinguish external evidence,
observations and projections, and link results to contributing trajectories.

Scheduler and Trajectory own measurement through integration, including failed
attempts, repairs and attributable Architect/review effort. Product costs use the
configured ordered whole-source price basis, initially OpenRouter then OpenCode,
independent of execution provider or subscription. Skip unavailable sources;
missing applicable prices stay unknown. Preserve chosen-source provenance, exact
provider/model/effort and measured tokens. Published zeros need source support;
native session charges remain collapsed diagnostics, not market rates. Refresh
reprices unchanged usage; price lookup never authorizes inference. Preserve compact
Model / Accepted / Cost-task comparison and one latest genuine artifact-backed
acceptance credit per explicitly linked goal, including all correction effort.

## 3. Plan evolution and research

Users revise task goals and acceptance through Architect conversation. Preserve
previous specifications and attempts; reconcile affected dependencies and active
work while independent work continues. Tasks shows the current specification and
history; a direct specification editor is later work.

Architect should be able to delegate focused code investigation and current-web
research using native agents and reusable repository context. Guided model
configuration uses the same mappings as Models. Useful source findings and
pitfalls should carry into relevant later work without growing agent prompts.

## 4. Complete usable release

A complete usable release belongs in the public repository. Continue dogfooding
on other machines and real tasks; no announcement is planned.

The installed package must work without this development checkout, preserve work
and settings across supported restarts/upgrades, and have a supported backup and
restore path. Finish versioning, license/notices, host compatibility and setup/
upgrade documentation. Keep the one-plugin distribution without a separate LAZERS
daemon or inference server.

## References

- Research and decisions: `.agents/docs/phase-review-plan.md`
- Proactive recovery behavior and acceptance: `design/proactive-worker-recovery.md`
- Live product verification behavior and acceptance: `design/live-product-verification.md`
- Recovery handoff and clarification: `design/recovery-handoff-contract.md`
- Current delivery/defects: `.agents/docs/production-audit-and-next-phases.md`
  and `.agents/docs/evidence/architect-context-lifecycle/review.md`
- Radar prior art: https://github.com/thejustinwalsh/gh-wat-dis
- Model/persona research: `.agents/docs/implementor-profiles.md`
  and `.agents/docs/research/phase-planning/models.md`
