# Architect prompt and product-intent review

## Result

Rewrote `src/architect.md` around its standing responsibilities. Removed repeated
recovery procedures, repeated task-authoring rules, a fixed Auditor model reference,
and a managed-usage limitation already described by the tool itself. Kept product
guidance in packaged `src/` files; no private repository plan is needed by an install.

This is a source and instruction-coverage review. Passing the registration,
runbook-delivery and planning tests does not establish autonomous behavior or
complete product readiness.

## Findings corrected

| Finding                                                                                                        | Correction                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Specify` and `Route and submit` repeated task boundaries, checks and runtime ownership.                       | One task-definition section and one orchestration section.                                                                                            |
| Standing prompt repeated retained-repair, check deadline, verification retry and managed-usage tool contracts. | Keep the decision rule and exact-attempt ownership; retain procedures in existing tool descriptions, notices and runbooks.                            |
| Human-supplied plans and optional brainstorming were implicit in the standing prompt.                          | Explicitly check supplied plans against code, preserve settled decisions, surface gaps/tradeoffs and offer brainstorming when direction remains open. |
| Drafting guidance said “ask everything”; the shared reviewer prompt said to exhaust the plan before work.      | Ask only unresolved material product/acceptance questions; resolve code facts, routine implementation and scheduling without asking the human.        |
| Brainstorm guidance used request size as a reason to reopen direction.                                         | Unresolved direction/tradeoffs trigger an optional brainstorm; a long clear plan does not.                                                            |
| Workflow prose assigned integration to the human; the tutorial implied a separate dispatch request.            | Architect integrates authorized work; plan submission starts eligible scheduling. Publication remains the user's decision.                            |
| Website described scopes as “locked in.”                                                                       | Describe scope definition; do not imply every scope divergence invalidates work.                                                                      |

## Product-goal coverage

| Stated goal and source                                                                                           | Standing instruction / existing product boundary                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Research and clarify before tasking: `README.md`, `website/src/Sections.tsx:Architect`.                          | `src/architect.md:Understand`: current source research, supplied-plan critique, material questions, optional brainstorm and preserved decisions.                                                         |
| A coherent task, not one task per edit: `docs/reference/contributor-contracts.md:Task specifications and plans`. | `Specify`: features by default, worthwhile splits, related checks/fixes with one worker, required producers and consumers.                                                                               |
| Native workers and runtime-owned state: `website/PRODUCT.md:Positioning`.                                        | Opening and `Submit and orchestrate`: delegate through LAZERS; runtime owns admission/dispatch/checks/retries/transitions. No second scheduling procedure in the prompt.                                 |
| Useful parallelism: `website/src/Sections.tsx:Scheduler`.                                                        | Behavior/API prerequisites only, whole-plan meaning of `afterPlans`, isolated worktrees for independent features, actual scope/capacity coordination, idle-slot blocker review.                          |
| Configurable model choices: `docs/reference/contributor-contracts.md:Routes and workers`.                        | Preserve configured routes and explicit overrides; configured Auditor route replaces the standing prompt's fixed model name. Resolver/native availability remain code responsibilities.                  |
| Checks, code health, review and authorized integration: `website/src/Sections.tsx:Checked`.                      | Project checks with formatting/lint auto-fix, Auditor first for audit/refactor, review diffs/callers/behavior, proportional repeated checks, recorded integration and runtime cleanup.                   |
| Durable repair, history and human escalation: `docs/reference/contributor-contracts.md:Runtime authority`.       | Preserve the exact retained worker, inspect trajectories, use runtime controls, fix check failures without replaying implementation, resolve actionable work, ask a concrete human decision when needed. |
| User controls publication: `website/PRODUCT.md:Product Principles`.                                              | Integrate into the authorized target; publish only when requested.                                                                                                                                       |

Task/Radar/Trajectory/Models/Changes rendering, cursor correctness, token accounting,
market pricing, provider limits, optional GPU inference and PR execution-home behavior
are implementation responsibilities. They do not belong as feature manuals in the
Architect prompt. This rewrite does not establish that those systems meet every
website claim. The observed Changes renderer exception and unfinished PR/concurrency
work remain separate implementation work; no readiness claim follows from this review.

## Where removed procedures still arrive

- `src/runner/tools.ts:registerRunnerTools` and `src/runner/schema.ts:CommandInput`
  describe retained repair, exact attempt IDs, verification retry, pause/cancellation
  and explicit deadline semantics.
- `src/runner/outcome.ts:outcomeText` supplies failed retained-verification guidance.
- `src/runner/recovery-bundle.ts` delivers recovery and worker-concern runbooks.
- `src/guidance/index.ts:runbook`, `Delivery` and `pointer` retain progressive delivery
  and retrieval. No new runbook, tool, permission, state or gate was added.
- `src/managed-usage/tools.ts:registerManagedUsageTools` describes its unavailable
  enrollment boundary directly. Removing that paragraph does not enable enrollment.
- `src/planning/index.ts` bundles the shared reviewer text and individual reviewers.
  `PlanResolver`'s existing conversation/owner-answer contract is unchanged.

## Checks

- `bun run verify`: formatting/lint auto-fix and checks pass; 118 existing warnings,
  zero errors.
- Registration, runbook delivery, planning decision and task submission tests:
  25 pass / 487 assertions across five files.
- Guarded multi-file check execution and guidance suite: 13 pass / 366 assertions
  across three files before the final wording changes; the guard remains present.
- Server bundle and static website builds pass.
- Standing prompt: 235 to 130 lines; 2,174 to 1,057 words; estimated tokens
  3,128 to 1,523 (51.3% fewer). Measurements use the installed `gpt-tokenizer`
  `o200k_base` encoding, not a measured Sol provider bill. They exclude tool
  schemas, source maps, conversation and runtime notices.

## Registered prompt check

After rebuilding and reloading the regular service, `client.agent.get` returned
the shortened base plus the existing System One guidance: 1,322 words in total,
including 281 words appended by `src/webgpu/server.ts` and
`src/webgpu/review-tool.ts`. This review did not change System One. The live
registered prompt contains supplied-plan review, optional brainstorming,
`lz-verify-task` and the parallel implementation rule. Native Architect and the
original LZ-286 worker remain active; the location reports no pending forms.
These are activation observations, not proof that a future plan will be good.
