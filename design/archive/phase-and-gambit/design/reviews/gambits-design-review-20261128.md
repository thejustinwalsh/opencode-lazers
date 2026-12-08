# Gambits design review

Reviewed `design/gambits.md` at SHA
`658cb8a9cab381cd2bd96f56143375bd9d9a2f07a6d1c574c594a47db70b2c0e`.
The repository source was `d758c9be9` (`docs(code-review): record pinned symbol integration evidence`)
at review time. The plan was untracked and no product files were changed by this review. The
linked assessment was reviewed at SHA
`885de41c5106e03d18720e6f96d5fbb6b53bf13a130c084c42ab7f68e7e99493`.

## Verdict

Conditionally approve the direction, not the implementation plan yet. The constraints are good:
one configured strong Builder, no Omni/D1/GPU prerequisite, lexical/package applicability before
semantic retrieval, existing SQLite/capacity/scheduler, append-only evidence, and no claim that
context delivery itself improves work. The plan still has six P0 holes that can produce false
guidance or a permanently stuck native run: evaluation has no executable rule, the Builder has no
valid native-capacity/parent-session path, known-failure delivery has no existing hook, lifecycle
registration is unspecified, scheduled work is not durable, and the proposed source/index seam is
not present as described.

Keep the feature independent of Changes/semantic review and PR/trunk workflows. Gambits must be
an optional input to those paths, never a prerequisite for them.

## Findings by priority

### P0 — fix before implementation

1. **Section 7 cannot be implemented or safely auto-retire.** “Improving”, “harmful” and “no
   worthwhile benefit” have no outcome definition, comparison unit, baseline, effect threshold,
   cost treatment, or transition event. “Sample counts and uncertainty” is not a rule. Pooling
   tasks with different package versions, model/effort, trigger (proactive versus rescue), or
   simultaneous Gambits would turn confounding into a ranking. A sparse all-success sample could be
   promoted and a sparse all-failure sample could be retired unless the rule explicitly leaves both
   unresolved.

   Smallest correction: version a single evaluator and keep treatment, control, and rescue
   contexts separate. For a proactive candidate, key observations by
   `(project, package/version, API-or-error class, model/effort, trigger)` and assign eligible real
   tasks to candidate/no-candidate with a stable hash of `(taskID, gambitID)`. This is an optional
   guidance control, not withholding user instructions or manufacturing a failure. A task terminal
   outcome is one Bernoulli observation (accepted without a later correction is success; failed,
   cancelled, or corrected is failure); later recurrence is a separate adverse event. Use
   independent `Beta(1,1)` posteriors for treatment and control and draw `delta = p_t - p_c`.

   Use one practical effect size, `5` percentage points, and one posterior confidence level:

   - `P(delta >= .05) >= .95`: `improving`; activate and rank by posterior expected delta among
     equally applicable active versions.
   - `P(delta <= -.05) >= .95`, or a concrete regression explicitly linked to the advice:
     `harmful`; retire in the same transaction that records the evidence.
   - `P(abs(delta) < .05) >= .95`: `no-benefit`; retire as ineffective.
   - Otherwise: `unresolved`; do not promote, and only allow bounded exploratory delivery before
     the next scheduled review.

   A missing/mismatched control, multiple simultaneous Gambits, or a rescue delivery is marked
   observational and cannot promote or “no-benefit” retire. It may still retire on a concrete
   regression. Report active-time/tokens and delivery/research cost as separate deltas; do not
   invent weighted utility points. If a cost decision is required later, add a separately versioned
   non-inferiority rule rather than silently folding cost into quality. This rule is simple enough
   for a deterministic TypeScript evaluator and a fixture table, yet sparse data naturally remains
   unresolved through the Beta prior.

   The XState events must carry the evaluated context key, observation IDs, posterior summary and
   evaluator version. A new revision always starts with a fresh prior. Ranking must first filter
   exact package/version/path/API applicability, then lifecycle status, then the estimate; FTS score
   is a relevance tie-breaker, never evidence of benefit.

2. **The native Gambit Builder path is assumed, not wired to this repository's APIs.**
   `src/models/agent-ids.ts:5-30` has a closed `LAZERS_AGENTS` list and closed
   `AgentRouteID`; `src/models/contract.ts:65` and the assignment view also enumerate the four
   agents. `src/planning/register.ts:56-81` registers five fixed read-only planning children and
   falls back from `lazers-planning` to the Implementor route. `ModelMappingResolver` and
   `ModelMappingStore.agentRoute` (`src/models/mapping-store.ts:189-204`) accept only those closed
   subjects. Adding `gambit-builder` requires updating registration, route schemas, labels,
   settings output, panel data, transforms, and permissions. Merely mentioning
   `ModelMappingSubject`, `resolve` and `applyAgentRoute` is insufficient.

   More importantly, `PlanningHost.create/prompt` (`src/planning/host.ts:65-130`) calls native
   `session.create` directly. It does not reserve delegated capacity. A Builder run must use
   `DelegatedAgentCapacity.ensureNativeQueued`/`waitForNative`, bind the created child with
   `bindNativeChild` (`src/runner/delegated-agent-capacity.ts:1044-1175`), and release it on the
   observed native execution. The existing child observer in
   `src/runner/delegated-native-lifecycle.ts` and hooks in `src/runner/roles.ts:286-304` are the
   relevant seams. Do not copy PlanningReviews and accidentally bypass capacity.

   Native child creation also requires a live/valid `parentSessionID`. Planning stores one from a
   caller; a weekly scheduler after restart may have no live parent. Define a durable run state of
   `deferred-no-parent` (or require Review now from a live Architect) and prove revalidation before
   `session.create`. Never retry forever and never create an unparented/fake session. The Builder
   must require its explicitly configured route; the existing planning fallback to Implementor is
   not acceptable for the “one configurable strong research model” guarantee.

3. **“Known failure supplies a matching Gambit” has no extension point or safety boundary.**
   `lz-get-task` currently returns task instructions, the frozen plan map and `ProjectIndex.taskContext`
   source (`src/tools.ts:408-522`). It does not receive failure context. The recovery detector is
   deliberately advisory and does not steer (`src/recovery/detector.ts:17-23`); the checkpoint tool
   sends a durable synthetic request to the exact admitted worker
   (`src/recovery/tools.ts:180-260`). `recordTaskAdvice` is Architect-only and task-bound
   (`src/tasks/rpc.ts:54-105`), not a general recovery injection seam.

   Specify one narrow path: normalize the recorded check/tool failure for lookup while preserving
   the original error, select only an active exact-scope Gambit, and add its text to the existing
   Architect-owned checkpoint guidance before `lz-checkpoint-recovery-worker` sends it. Do not send
   a synthetic worker message from a lookup hook, bypass the assigned attempt, or create a new
   recovery hold. If that seam cannot be implemented in B, remove this behavior from v1 rather
   than claiming it is covered by the detector.

4. **The Gambit lifecycle is not registered.** The repository requires XState machines and SQL
   calls the common transition function (`src/runner/lifecycle-machines.ts:253-304`). Add a named
   Gambit revision machine and a separate Builder-run machine to `lifecycleMachines`, with explicit
   events and persisted evidence. Define the atomic write that records an evaluation and changes
   delivery eligibility. “Retired is terminal” is fine for a revision; a revision must not be
   revived by a package refresh, restart, or retry. Changed applicability creates a new candidate.
   Builder cancellation, provider failure, partial result, and no-parent deferral need observable
   terminal/nonterminal states; they must not become a SQL-only hidden state.

5. **Scheduled review is only process-local unless the plan adds a durable due row.**
   `SchedulerCoordinator` is an in-memory one-process timer with non-overlapping participants
   (`src/runner/scheduler-coordinator.ts:40-220`). The project participant currently runs
   reconciliation/retention (`src/core/core.ts:339-354`); planning has a separate 1-second
   participant (`src/planning/server.ts:178-191`). A restart loses the timer. Persist `next_due_at`,
   `queued_work`, and the Builder run identity in the Gambit schema, have one project participant
   claim a due row, and coalesce it into one Builder run. “Off” must transition queued work through
   that same lifecycle. Review now should request the participant, not run the model in an RPC.
   This reuses the scheduler, DB, and capacity; it is not a new timer/daemon. A dead provider or
   unavailable parent must leave a durable retry/deferred state and release capacity.

6. **The source/index claim does not match current extension points.** `ProjectIndex.taskContext`
   is a bounded read of task-named paths or write-scope paths, with Repomix outlines
   (`src/context/index.ts:141-213`); `repoMap` is an orientation/export map, deliberately not a
   ranked source index. The new LZ-289 symbol producer is pinned to a code-review source and
   comparison (`src/code-review/symbols/producer.ts:112-159`), so it is not a project-wide Gambit
   package index. Fallow's WASM project/dead-code analysis can report dependency facts, but its
   `projectInfo` surface is entry points/workspaces, not imported API names
   (`src/audit/analyzer.ts:45-55`).

   The smallest v1 should not build a generic AFT-style source search. Index manifests,
   workspaces, resolved lockfile versions, and a bounded direct-import scan with explicit
   unsupported/dynamic coverage. Reuse `currentRepoMap`/`ProjectIndex` to give the Builder named
   representative source. Keep FTS5 for Gambit fields only (package/API/error/topic/body), not a
   second source authority. Make a generic source/symbol search a separate Changes/semantic-review
   increment. If FTS5 is not compiled in a deployment, fall back to exact normalized fields and
   lexical matching; the successful local probe is not a universal runtime guarantee.

### P1 — resolve in the plan before coding

- **Make package selection reproducible and honest.** The “roughly 5–10” target is acceptable as a
  coverage target, but the inventory needs direct-import file count, imported API names (when
  statically known), product/test/generated/vendor classification, workspace/package root,
  resolved version, source revision, and an unknown-coverage flag. Selection should be a short
  Builder explanation over those facts, not undocumented popularity weights. A package manifest
  entry alone is not usage. Package version/worktree identity must include canonical project root,
  manifest/lock hash and source revision; do not reuse facts across a version change.

- **Define delivery output and budget.** `taskInstructions` can already be large because it appends
  source context (`src/tools.ts:457-502`). Give Gambits a bounded measured slice of the existing
  context budget, select by exact applicability first, deduplicate by revision, and record the
  selected route, body and token count. A repeated `lz-get-task` must be an idempotent receipt, not
  a new trial. Do not mutate task advice or the frozen plan map to deliver a Gambit.

- **Keep rescue evidence observational.** A rescue correction is valuable and should be linked to
  the original failure, attempt, check and subsequent result, but a prior-failure comparison is not
  a causal control. It can inform ranking and Builder revision; it must not activate a Gambit or
  claim that the correction caused success.

- **Separate product guarantees from efficacy.** Mechanics can guarantee exact scope, provenance,
  no duplicate delivery, no task blocking, no acceptance mutation, and preserved raw failures.
  They cannot guarantee completion improvement. The plan should report those separately in the UI
  and dogfood notes. No embedding-vs-lexical conclusion is supported by the cited evidence; assess
  embeddings only after a primary comparison on LAZERS tasks.

- **Tighten research permissions and provenance.** The planning agents deny `webfetch` and
  `websearch` (`src/planning/register.ts:31-53`). A Builder that researches official docs,
  migrations and issues must have explicit read-only research permissions and record URLs,
  retrieval time, package/version applicability, and source revision. If external research is
  unavailable, keep a partial candidate with that limitation; do not silently use Omni, D1, a
  local model, or the Implementor route.

- **Use the existing cost basis.** Builder and delivery receipts should store exact provider/model/
  effort and measured tokens, then use the configured ordered price sources. A missing quote is
  unavailable evidence, not zero or “unknown” cost. Initialization cost is one-time and should be
  shown separately from per-delivery cost.

### P2 — simplify or defer

- Defer a dashboard, noisy Tasks-list badges, embeddings, generic memory injection, and a second
  source-search service. The detail/trajectory view can initially show a compact receipt and the
  evaluator summary.
- Do not make the UI show an exact top-5/10 promise. Show the observed inventory and the Builder's
  selected packages/reasons; unsupported manifests remain visible and non-blocking.
- Do not add a separate compressor, D1 gate, process manager, external binary, GPU/Omni
  prerequisite, or worktree for research. A read-only Builder child can inspect the canonical
  project checkout; it must not produce a fake source commit.

## Research assessment

The assessment is directionally responsible and its caveats should be retained in the plan:

- Repoformer supports selective retrieval in its trained repository-completion setting, not a
  promised LAZERS speedup. CodeRAG-Bench supports measuring both retrieval and generator use, not
  FTS5 superiority.
- VibeMemBench and MemDev-Bench are useful recent preprint signals that memory can help or harm;
  their solver/task settings do not establish this product's causal effect. Evaluating AGENTS.md
  supports avoiding permanent prompt prose and measuring cost, not rejecting all retrieval.
- AFT's pinned code demonstrates query lanes/zoom/deduplication; its benchmark is self-reported
  query latency and its README says the reproducible comparative suite is pending. Magic Context
  demonstrates source-linked expansion and idempotent recall mechanisms, not a completion gain.

Therefore the plan must say “we measure Gambit efficacy” rather than “research proves this works.”
It should not claim embeddings beat lexical/D1 without a primary comparison. The evidence links are
useful anchors: [Repoformer](https://proceedings.mlr.press/v235/wu24a.html),
[CodeRAG-Bench](https://aclanthology.org/2025.findings-naacl.176/),
[VibeMemBench](https://arxiv.org/abs/2609.23570),
[MemDev-Bench](https://arxiv.org/abs/2610.27524), and
[Evaluating AGENTS.md](https://arxiv.org/abs/2602.11988).

## Proposed minimal v1

1. **Inventory and candidate authoring:** one project-scoped schema module stores package facts,
   candidate/revision provenance and Builder receipts. Read package/workspace manifests and the
   lockfile, scan direct imports with explicit coverage, and give the Builder five-to-ten selected
   packages plus representative `ProjectIndex`/repo-map source. No generic source search.
2. **One explicit Builder route:** add `gambit-builder` through every closed agent/settings enum,
   with a read-only research permission set and an explicit configured model/effort. Start only
   from a live parent or a durable deferred state; reserve/release existing native capacity.
3. **Useful delivery:** inject only active, exact package/version/path/API matches into the existing
   `lz-get-task` response, with one idempotent delivery receipt and a bounded measured token slice.
   Add the narrow known-failure match only through the Architect-owned recovery checkpoint seam;
   otherwise defer that behavior rather than synthesize worker prompts.
4. **Measured outcomes:** record terminal task/check/repair/recurrence facts and delivery cost. Use
   the versioned Beta posterior rule above. Keep rescue/multi-Gambit data observational; retire
   harmful/no-benefit revisions automatically and never inherit a prior score.
5. **Maintenance:** persist due time and one coalesced review item; register one project
   `sharedScheduler` participant that claims it and runs the Builder only when capacity and a valid
   parent are available. Add `Review now`, Off, and retry/deferred states. Keep raw evidence and
   every prior revision.

This still satisfies the core product contract without making Gambits a prerequisite for current
task execution, Changes, semantic review, or PR/trunk workflows. It deliberately leaves generic
source search and embeddings as later measured increments.

## Acceptance anchors

Before implementation is considered ready, add tests for: closed-agent route registration and
explicit no-fallback behavior; native capacity admission/bind/release and missing-parent recovery;
idempotent task and failure delivery; version/package/worktree mismatch; FTS5-unavailable fallback;
all posterior outcomes with sparse/confounded observations; atomic harmful/no-benefit retirement;
fresh-revision priors; scheduler restart/Off/Review-now/coalescing; provider failure and capacity
release. Dogfood observations must label fixture-driven lifecycle tests separately from measured
production efficacy.
