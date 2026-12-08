# Gambits

Status: proposed implementation plan. No Gambit runtime is implemented by this document.

## 1. Product contract

A Gambit is concise guidance for a specific package, API, code area or recurring failure. LAZERS supplies it when it applies. Recorded outcomes determine whether LAZERS keeps, revises or retires it.

The first release delivers five behaviors:

1. Project initialization indexes package use and researches the most useful initial Gambits.
2. Task startup supplies the most relevant Gambits with the existing task/source packet.
3. A known failure supplies a matching Gambit through existing repair or Architect steering.
4. Recorded outcomes update each Gambit's contextual rank automatically.
5. Scheduled review revises or retires guidance that does not help.

Gambits never authorize edits, change acceptance, hold a task or replace user instructions. Existing Fallow health checks, Architect review and worker recovery retain their roles.

## 2. Scope and research

Version one uses package/path/API matching and SQLite FTS5. It does not invoke a decision model for each lookup. It needs no local model, GPU, embedding service or new binary. Omni continues to serve its optional speech features; Gambits do not depend on it for summaries.

The configurable Gambit Builder model performs research, synthesis and revision. If text needs summarization, that same route can summarize it. A separate compressor agent and compulsory D1 step add no necessary behavior here.

| Research                                                                                | Finding relevant to this plan                                                                                                          | Design consequence                                                                                         |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| [CodeRAG-Bench, NAACL Findings 2025](https://aclanthology.org/2025.findings-naacl.176/) | Evaluates sparse and dense retrieval and downstream code generation. Retrieval quality and the generator's use of context both matter. | Indexed retrieval selects context. Measure completed work; do not infer success from search scores.        |
| [Repoformer, ICML 2024](https://proceedings.mlr.press/v235/wu24a.html)                  | Selective retrieval avoids unhelpful context; reported speedups concern its completion setting.                                        | Supply guidance for the current task or failure, rather than an entire package handbook.                   |
| [VibeMemBench, 2026 preprint](https://arxiv.org/abs/2609.23570)                         | Eleven of twelve tested memory-system/solver pairings did not exceed memory-off, despite useful experience in the history.             | Record delivery and subsequent outcomes. Storage and an agent's positive review do not establish benefit.  |
| [MemDev-Bench, 2026 preprint](https://arxiv.org/abs/2610.27524)                         | Reusing inapplicable memory causes failures; raw trajectories retain process information that compressed memories omit.                | Preserve original failures, attempted fixes and source links. Match current applicability before delivery. |
| [Evaluating AGENTS.md, v3](https://arxiv.org/abs/2602.11988)                            | Context files did not generally improve completion and increased average inference cost in the evaluated settings.                     | Keep Gambits out of permanent agent prompts and record their injection cost.                               |

These results support selective, measured guidance. They do not establish that embeddings always beat lexical matching, or a head-to-head result against LAZERS' decision model. Exact package identities already provide strong applicability signals. FTS5 is the small available starting point; optional embeddings can be assessed later without changing Gambit storage or delivery. A one-shot probe on this checkout successfully created an FTS5 table and ranked a query through `bm25()`.

[The research assessment](reviews/context-search-and-memory-20261128.md) contains upstream AFT/Magic Context source anchors and additional studies. Borrow search, direct context, source provenance and deduplication. Do not import their process managers, replacement compaction or generic memory injection.

## 3. Existing extension points

| Responsibility                    | Existing code                                                                                          | Needed extension                                                                                                                |
| --------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Source boundaries and orientation | `ProjectProfile.source`, `currentRepoMap`, `ProjectIndex.taskContext`                                  | Package usage facts and lookup over the existing source selection. Keep frozen plan maps distinct from current source.          |
| Worker packet and advice          | `lz-get-task` in `src/tools.ts`; `taskInstructions`; `recordTaskAdvice`                                | Select and include Gambit bodies in the same response, with delivery receipts.                                                  |
| Agent/model assignments           | `LAZERS_AGENTS`, `ModelMappingSubject`, `ModelMappingResolver.resolve`, `applyAgentRoute`              | One Gambit Builder agent and its independent model/effort assignment.                                                           |
| Outcomes and recovery             | `AttemptSchema`, `ProgressFactSchema`, `evaluateRules`, `HandoffStore`                                 | Join deliveries to existing failures, checks, corrections, acceptance and usage. Do not copy the trajectory into another store. |
| Scheduling and lifecycles         | `SchedulerCoordinator`, `sharedScheduler` in `core.ts`, `lifecycleMachines`, native delegated capacity | Due review, one coalesced native Builder run and explicit Gambit transitions. No separate timer or daemon.                      |

The relevant files are `src/context/`, `src/tasks/instructions.ts`, `src/tasks/advice.ts`, `src/models/agent-ids.ts`, `src/models/mapping-resolver.ts`, `src/models/observation-ledger-schema.ts`, `src/recovery/detector.ts`, `src/runner/scheduler-coordinator.ts` and `src/runner/lifecycle-machines.ts`.

## 4. Project initialization and preseed

### User flow

Project setup presents **Initialize Gambits**, the selected Builder model/effort and the packages found. Existing projects use the same action. Initial research starts once the user starts initialization with a configured route. Plugin load and window reload do not start paid research again.

The Builder assignment uses shared defaults and project overrides. Setup can suggest the configured Architect route; starting initialization saves the chosen route for Gambit Builder. Later Architect or Implementor changes do not silently change that assignment. The user can change it through the existing agent/model settings.

If no route is configured, setup offers model selection. Existing tasks continue without Gambits. A provider error keeps the research receipt and partial candidates; retry reuses that work. No fallback silently switches provider, effort or local model.

### Tool-assisted discovery

Initialization reads the repository's source definition, package manifests, workspace manifests and resolved lockfile versions. Initial implementation covers the JS/TS package/workspace forms used by the project, including Bun. Unsupported manifests remain visible as unsupported inventory; they do not block tasks or claim exact versions.

The index records each package's resolved version, importing source files, imported API names and representative locations. It distinguishes product code, tests and generated/vendor content. Count actual imports instead of manifest entries. Preserve scoped names and subpaths: `react`, `react-native` and `@tanstack/react-query` are distinct identities.

Use the existing JS/WASM source tooling where it supplies these facts. Report direct-import coverage honestly. Resolving every wrapper, dynamic import or transitive call is not an initialization prerequisite. No new global call graph is needed.

Code-area associations derive from actual files/imports and the project's workspace boundaries. Reuse immutable facts between compatible worktrees; apply changed-file overlays for their current code. A worktree's package version must not inherit a Gambit for a different version merely because it shares the canonical project.

### Strong-model research

Give Gambit Builder the ranked inventory and representative source in one context packet. It selects roughly 5–10 packages by observed usage, API nuance and relevant recorded failures. This is an initial coverage target, not a hard count. It records a short reason for each package selection.

Builder reads representative implementations and version-appropriate official documentation, migration guides and source/issues. It produces narrow guidance about the APIs this project uses. Repomix supplies orientation; source bodies remain available for behavior questions. A library may need several distinct Gambits, but package research must not produce a generic best-practices wall.

Store each result as a candidate with its research provenance. It receives no fabricated positive outcome score. Ordinary tasks continue while initialization runs. Package/version changes refresh affected facts and Gambits; they do not repeat the entire initialization.

## 5. Gambit content and storage

Each version contains five groups of facts:

1. Identity: project, Gambit ID, immutable revision and authoring run.
2. Applicability: package/version, optional API/error pattern and relevant source locations.
3. Guidance: situation, pitfall, recommended action and a small example when useful.
4. Provenance: documentation links, source revision and prior task/attempt or failure references.
5. Evaluation: lifecycle state, derived outcome summary and reasons for promotion, revision or retirement.

Research provenance and observed benefit are separate fields. A workaround does not become a project policy. Preserve previous versions, original failure history and user corrections.

Keep the small domain records in the existing plugin SQLite database: package inventory, Gambit versions, deliveries and Builder run receipts. Index searchable package/API/topic/body fields with FTS5. Use ordinary relational links to existing task/attempt/check/usage records. Evaluation summaries are derived and can be rebuilt; raw execution history remains authoritative.

Delivery receipts contain the exact Gambit revision, attempt, trigger, time in Unix milliseconds, selected route, delivered text/tokens and the other Gambits already present. A unique delivery identity prevents duplicate injection on retries and reloads. Repeating `lz-get-task` must not count as another independent trial of the same guidance.

Builder run receipts contain the purpose, selected model/effort, native session/input identity, package/source inputs, result references and measured usage. Use the native child-session and durable run patterns already demonstrated by `src/planning/host.ts` and `src/planning/reviews.ts`; do not run the five planning reviewers for every Gambit. Builder research has no code checkout to integrate, so it does not need a new worktree or a fake source commit. It still counts against delegated capacity and remains visible in native sessions/trajectory tracking.

## 6. Delivery at the useful moment

### Before implementation

`lz-get-task` matches the task's source paths, package use, APIs and task text. Exact applicability comes first; FTS5 ranks topic matches inside that applicable set. Keep package names in explicit fields rather than relying on substring matches. A plain text hit alone cannot override a package/version mismatch.

Return the highest-value applicable Gambit bodies with the existing readable task/source response. Deduplicate overlapping guidance and instructions already present. Prefer measured benefit in the relevant model/package/task context. Candidate deliveries are marked as trials internally; the worker sees normal concise advice. Do not fetch a catalog, resolve an index and request each body in separate calls.

The number of packages researched is not the number of Gambits injected. Select for this task and the existing model context allowance. Do not add a new universal character cap or bulk-inject all package guidance. Additional available skills can retain name/description discovery.

### After a failure

Use the recorded tool/check/product failure plus package/API/path context to find a known matching correction. Normalize volatile IDs and paths only for lookup; preserve the original error. An environment failure is not evidence that a library Gambit is wrong.

Include a match directly in an existing runtime repair/resume prompt when that flow already starts. Otherwise include it in the existing Architect recovery/checkpoint path. Architect steers the same worker with the concrete correction. Do not start a separate Builder turn for every error or bypass assigned-input/attempt bindings with direct synthetic worker messages.

Unknown or ambiguous failures use normal worker reasoning and Architect investigation. Their eventual correction can become a Builder review input. This adds targeted guidance to recovery; it does not create a new hold or tighten `evaluateRules` thresholds.

## 7. Simple evaluation and automatic retirement

### Record outcomes without a model judge

At a real check, repair or task outcome, update the delivered Gambits' derived statistics. Count whether the target failure recurred, whether the correction worked, later repairs, accepted/regressed work, usage and active time. Preserve links to the underlying receipts. An agent's claim of usefulness never supplies the score.

Compare the same delivery stage and compatible package/model/effort/task contexts. Keep proactive guidance separate from rescue after a failure. Include failed work and the cost of delivery/research/revision. Keep one-time initialization cost separate and show its amortized contribution; do not charge that scan to every delivery.

Version one exposes counts and estimated deltas for successful outcomes, target-failure recurrence, repairs, market cost per accepted task and active time. It has no arbitrary weighted points, token ceiling, trained reward model, contextual-bandit service or full causal inference platform.

For optional proactive candidates, accumulate interleaved with/without observations on eligible real tasks while keeping existing active guidance fixed. Rescue guidance uses comparable prior failures; label those estimates observational. Do not deliberately reproduce a failure, withhold user instructions or delay a necessary fix to create a control. Multiple simultaneous interventions remain visible as confounded observations.

### Decision rules

The deterministic evaluator records one of these conclusions for a version and its applicable context:

- **Improving:** comparable outcomes show a supported quality/recurrence improvement or lower net effort/cost without worse correctness.
- **Harmful:** a review links a concrete regression to the advice, or comparable outcomes support worse quality or net trajectory performance.
- **Unresolved:** observations are missing, confounded or too uncertain to support either claim.

Attach sample counts and uncertainty to the estimate. Implementation must specify and test a small, versioned statistical rule before enabling automatic promotion; sample count alone is not a success rule. No precise effect or threshold is claimed by this plan without review. The rule must handle sparse observations without marking them positive or declaring absence of proof to be proof of harm.

An improving candidate can become active. Harmful versions retire automatically. A version that shows no worthwhile benefit after evaluation retires or gets a Builder revision; it does not remain routine prompt content. Unused candidates cost no prompt tokens and need not be tested merely to fill a quota. Unresolved costly trials go to scheduled review for revision or retirement rather than unlimited delivery.

Use one XState lifecycle registered in `lifecycleMachines`:

| State       | Delivery                     | Transitions                                                                                                      |
| ----------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `candidate` | Applicable real-work trials  | Improving → `active`; harmful or rejected → `retired`; explicit disable → `retired`.                             |
| `active`    | Applicable routine selection | Harmful or no worthwhile benefit → `retired`; changed applicability → `candidate`; explicit disable → `retired`. |
| `retired`   | No new automatic delivery    | Terminal for that revision. A Builder revision creates a new `candidate`.                                        |

Retirement preserves history and does not revoke accepted work or change running task acceptance. A new revision does not inherit the previous version's positive score. User-written requirements are not retired as Gambits.

## 8. Scheduled review and recovery

Use the existing `SchedulerCoordinator` and the project's scheduler participant to check a stored due time. There is no per-Gambit timer and no new process. Cheap outcome updates happen on events; the due check does not scan all transcript history.

Settings offer a review interval, with weekly review as the proposed default, an Off choice and **Review now**. The interval is a user preference, not a task execution deadline. A due review with no new outcomes, relevant package changes or queued corrections completes without a model call.

Coalesce pending work into one tracked Gambit Builder run for the project. Give it the changed package facts, weakest or stale Gambits and relevant outcome excerpts. It can research, simplify, merge redundant guidance, propose new candidate revisions or retire versions. Retirements and their reasons are durable; a rewrite never overwrites previous evidence.

Automatic scoring can stop harmful delivery before the next scheduled Builder review. A new failure can queue a review item without immediately starting another model. Builder jobs use ordinary delegated capacity and normal task priorities. They do not monopolize slots while user implementation waits.

Use recorded native session/input identities after restart. Reconcile existing activity before starting a replacement run. Preserve partial results when the provider fails. A stopped or unreachable Builder cannot block task dispatch. Run state/receipts use the existing explicit lifecycle/run patterns; no SQL-only hidden workflow or background retry loop is permitted.

## 9. Settings and visible behavior

Use existing Settings and agent assignments, with five concise controls:

1. Gambits enabled for this project.
2. Gambit Builder provider/model/effort, with shared defaults and project override.
3. Initialize or refresh package guidance.
4. Review interval and Review now.
5. View delivered guidance and its measured outcomes from the task/trajectory details.

Initialization shows package selection and actual progress. A Gambit detail shows its scope, source links, current version and useful outcome/cost facts. Keep statistical diagnostics expandable. Do not add a dashboard, noisy badges or long explanatory rows to the Tasks list for this feature.

Disabling delivery leaves history readable and cancels queued maintenance for that disabled scope through its normal lifecycle. Audio settings remain independent. Test the complete workflow with no local model configured and no GPU window connected.

## 10. Implementation plan

Architect should form coherent feature tasks from these increments and current source overlap. This plan does not prescribe one task per file.

| Increment                 | Deliverable                                                                                                                                                        | Depends on                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| A. Initialize and preseed | Package/code inventory, Gambit storage and FTS5, Builder agent/route, resumable native initialization, concise Settings controls.                                  | Existing native agent/model, source context and capacity flows. |
| B. Deliver and measure    | Single-call initial guidance, known-failure delivery through existing repair/Architect paths, deduplicated exposure and outcome recording, task/trajectory detail. | A.                                                              |
| C. Evaluate and maintain  | Reviewed deterministic scoring rule, XState transitions, shared-scheduler review, automatic retirement and versioned revision.                                     | A and B.                                                        |

Each increment includes behavior tests and the affected native walkthrough. Do not launch a new embedding/runtime port, generic memory platform or UI redesign as a dependency.

## 11. Acceptance and observation

Behavior tests must cover these five groups:

1. Package/workspace identity, version differences, source filtering and changed-file overlays; missing/unsupported inputs stay explicit.
2. Initialization retry/restart, exact configured route, missing local models, partial results and capacity release.
3. Relevant upfront and known-failure delivery, no duplicates on rereads/restarts, original error preservation and ordinary execution when no Gambit matches.
4. Sparse/confounded data, cost overhead, failed-task inclusion, harmful/no-benefit retirement, fresh revision trials and every lifecycle edge.
5. Scheduled coalescing, Off, Review now, no new-data model call, provider failure/restart, and task progress while maintenance waits.

Dogfood in the regular OpenCode instance after integration. Initialize this repository using the configured strong model and its actual package use. Observe selective delivery on real queued work. Exercise a known failure and subsequent correction without inventing a benchmark task. Exercise retirement and revision through scoped test fixtures when no natural harmful case occurs; report fixtures separately from observed production benefit.

Record Builder and delivery usage, task outcomes, model routes, timing and operator interventions. Passing tests and successful message delivery establish mechanics, not improved trajectory performance. Report the early effect estimates honestly; continue automatic measurement after rollout. The feature's usefulness depends on that ongoing evaluation, not an initial positive model review.
