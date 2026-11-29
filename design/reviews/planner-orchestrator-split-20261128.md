# Planner / Architect separation: source and research assessment

Status: shelved by the user. Keep Architect on a frontier model; use a different
frontier model for Auditor's adversarial review and fixes. Retain the existing
scheduler-led workflow. The separate cheap-coordinator / strong-Planner flow below
is research only, not an implementation plan or backlog instruction.

## Assessment of the shelved option

The split is viable. A native-agent configuration and concise delegation guidance
can test the idea using existing draft/submission tools. A reliable first-class
Planner needs a moderate extension to authoring, interview continuity and model
configuration. Replanning already-dispatched work is the larger part. It does not
require a second scheduler, a new agent framework or rewriting worker execution.

The explored ownership split was:

```mermaid
flowchart TD
  U[User request or supplied plan] --> A[Architect: coordinate]
  A --> P[Planner: research, clarify, design and decompose]
  P --> Q[Native question when a material choice remains]
  Q --> P
  P --> D[Stored plan revision and task drafts]
  D --> A
  A --> T[Existing self-review and task submission]
  T --> R[Existing scheduler and native workers]
  R --> A
  A -->|Changed intent, assumptions or approach| P
  A -->|Review, integrate and record| I[Authorized target and cleanup]
```

Planner owns technical planning and replanning; Architect owns submission and
operational coordination. Runtime still owns scheduling, transitions, capacity,
checks and recorded execution. A Planner result does not accept work. Keep
normal human authorization and configured OpenCode permissions.

## What the repository already supports

| Capability                                             | Current source                                                                                                                                  | Reuse or gap                                                                                                                                                                                                         |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Different model routes by role                         | `src/models/agent-ids.ts:LAZERS_AGENTS`, `ModelMappingSubject`; `src/models/mapping-resolver.ts:ModelMappingResolver.resolve`                   | Layered mappings already exist. The closed role list has no plan-authoring Planner.                                                                                                                                  |
| A Planning model selection                             | `src/planning/register.ts:PLANNING_ROUTE_ID`, `planningModel` in `src/planning/host.ts`                                                         | This route currently selects the five review agents, with an Implementor fallback. It is not a strong plan author. Do not silently describe that fallback as the chosen strongest model.                             |
| Planning agents                                        | `registerPlanningAgents`, `PLANNING_PERMISSIONS`, `src/planning/shared.md`                                                                      | Existing agents review a supplied plan, see no author conversation, cannot rewrite it, and cannot use web or plan tools. Changing only their model does not implement this proposal.                                 |
| Persistent task drafts                                 | `src/planning/draft.ts:PlanningBody`, `TaskDraft`; `src/planning/tools.ts:PlanDrafts.storeBody`                                                 | Drafts already contain plan fields, real task proposals, dependencies, assumptions and open decisions. Reuse them instead of inventing another task format.                                                          |
| Submission without rewriting                           | `src/planning/tasking.ts:PlanTasker.call`                                                                                                       | Submits stored proposals through the ordinary task path and assembles their graph. Architect can submit the strong Planner's exact revision instead of interpreting and retyping it.                                 |
| Native child sessions and actual execution observation | `src/planning/host.ts:PlanningHost`, `planningHost`; `src/runner/roles.ts` subagent hook                                                        | Native sessions already support the interaction. The subagent-tool path joins existing delegated admission. Do not bypass it with another process or unaccounted direct-API children.                                |
| Recoverable planning runs                              | `src/runner/lifecycle-machines.ts:planningMachine`, `planningRunMachine`; `PlanningReviews`                                                     | Draft/review state and native-session recovery patterns exist. The current review result schema and terminal `reviewed` state do not represent authoring and interview completion without an explicit extension.     |
| Source-map reuse                                       | `src/context/repo-map-store.ts:currentRepoMap`; `createPlanningReviews`                                                                         | Planning reviews already receive a cached map. `ensureArchitectRepoMap` currently admits agent `architect` only; a new author needs explicit source-context delivery. A map is orientation, not the code's behavior. |
| Human questions                                        | `PlanningBody.openDecisions`; `PlanResolver.call` in `src/planning/tools.ts`; native session form API indexed in `.agents/docs/opencode-api.md` | Native questions and durable decisions exist. Child question visibility, answer origin and handoff after a parent renewal need integration; do not assume a child form appears clearly in the parent.                |
| Revisions before dispatch                              | `PlanDrafts.storeBody`                                                                                                                          | Existing expected-revision updates support a Planner returning after review.                                                                                                                                         |
| Replanning after dispatch                              | `PlanDrafts.storeBody`; `src/task.ts:TaskSpecSchema`; `src/runner/schema.ts:PlanInput`                                                          | `tasked` drafts cannot be edited; task/spec and node revisions are literal 1. Returning to Planner is easy; applying changed task intent safely is not an existing general revision operation.                       |

`PlanningBody` is therefore a useful handoff already, but “Planning agents” in the
current UI must not be mistaken for the role described here.

## Research and its limits

| Primary source                                                                                             | Finding relevant to this decision                                                                                                                                                                        | Limit for LAZERS                                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Plan-and-execute implementations, LangChain, 2024](https://www.langchain.com/blog/planning-agents)        | Separates an expensive planning call from execution and returns results for replanning. LLMCompiler's task graph and separate execution unit illustrate the same ownership separation.                   | An implemented pattern, not proof of savings for our model pair or code integration workflow. Do not add LangGraph to reproduce it.                                                                                    |
| [PaT, ACL 2026](https://aclanthology.org/2026.acl-long.1703/)                                              | Uses a cheaper generator with a powerful planner after verification failure; authors report comparable performance with approximately 69% less inference cost.                                           | Code-generation benchmarks, not autonomous repository integration or human interviews. Its selective intervention policy differs from mandatory upfront planning.                                                      |
| [Planning-Coding Separation, November 2026 preprint](https://arxiv.org/abs/2611.04320)                     | Reports that planning and coding can be assigned to different models, and a large planner plus smaller coder can sometimes match using the large model for both.                                         | The primary abstract supports feasibility, not a universal best pairing, a measured LAZERS gain, or a capable cheap reviewer. Do not import secondary summaries' detailed scores as verified results.                  |
| [Plan-and-Act, ICML 2025](https://arxiv.org/html/2503.09572v3)                                             | Separates planning from actions. Its WebArena-Lite ablation improves from 43.63 to 53.94 with dynamic replanning after the prior training stages.                                                        | Uses trained web agents, not this coding workflow. The authors explicitly identify replanning after every action as inefficient; do not copy that cadence.                                                             |
| [Planning representations, May 2026 preprint](https://arxiv.org/html/2605.29927v1)                         | Mixed planner/executor pairs often beat same-model pairs on hard web tasks. Preferred plan representation depends on the executor; its best tested pairing uses the smaller model as planner.            | “Strongest model is always the best Planner” does not follow. Treat the user's strongest-model binding as a chosen policy and measure how downstream agents use its plans.                                             |
| [Teams of Coding Agents, October 2026 preprint](https://arxiv.org/html/2610.17471v1)                       | On ProgramBench, teams improve results but cost 3–7 times a solo run. A strong lead with cheaper planning workers is efficient; fixing workers while improving the lead improves outcomes substantially. | This lead also makes technical decisions and implements/verifies. It does not directly test a thin cheap coordinator with a strong technical Planner. It warns against leaving hard judgment in the cheap coordinator. |
| [Equal-inference-cost multi-agent study, 2026 preprint](https://arxiv.org/abs/2609.04217)                  | Under its fixed-call setup, a planner/executor/critic team does not significantly beat the evolved single executor on ALFWorld; added roles are not automatically useful.                                | Same frozen small backbone and non-coding environments; not a refutation of heterogeneous models. Count coordination cost and compare a real baseline.                                                                 |
| [Building Effective Agents, Anthropic, 2024](https://www.anthropic.com/research/building-effective-agents) | Recommends simple composable patterns and explains dynamic orchestrator/worker decomposition.                                                                                                            | Engineering guidance, not a causal experiment or justification for another orchestration framework.                                                                                                                    |

Inference: the proposed separation is well supported as a design pattern. Neither
research nor our current trajectories prove that the selected cheaper Architect
will preserve outcome quality or reduce total cost. A cheap model that repeatedly
misroutes, paraphrases a plan incorrectly, or fails to notice bad work can erase
Planner savings.

## Smallest useful implementation

### 1. Prove delegation with current components

A native authoring agent with a selected model can research and return task drafts;
Architect stores them with `lz-plan-draft` and submits with `lz-plan-task`.
Use the existing native subagent interface and capacity path, not an external CLI
or new harness. This tests model cooperation without migrating task history or
first building a generalized role framework.

For a shipped feature, register a named Planner and expose its independent
provider/model/effort mapping beside Architect. Preserve user/project route choices.
Keep the current reviewers distinct. A dedicated plan author needs normal source
and web research plus relevant planning tools; the review agents' blanket
read-only permissions are inappropriate for it. Respect configured permissions.
Planner drafts; Architect continues to own task admission and integration.

### 2. Return a stored plan, not a rewritten transcript

Planner receives the original request or human plan, settled answers, current
project/branch target, cached source orientation, relevant existing work and the
specific change or blocker. It can progressively read current code and external
sources. Do not run duplicate full-repository discovery in Architect first.

Planner returns a planning ID/revision, complete task drafts and dependency graph,
concise source findings/research links, remaining material questions and important
execution assumptions. Task-specific research travels in task context/guidance;
link longer research instead of copying it into every prompt. Architect renders
a short user-facing breakdown and submits the stored revision unchanged.

Planner owns the questions and recommendations. Keep the human interaction on a
clear native question surface; if the parent must relay it, preserve question and
answer identities instead of paraphrasing. Existing `PlanResolver` checks
conversation citations against the caller's own session, so child answers cannot
be presumed to exist in the parent's history. Verify answer propagation explicitly.

The run receipt binds project, parent/coordinator, Planner session, route and exact
planning revision. Reuse the native lifecycle and existing durable storage where
they fit. A restart must reconcile the existing child and pending question before
creating another run. Apply XState to the authoring run's actual transitions;
this is not authority to introduce another workflow layer or acceptance gate.

### 3. Return to Planner for changed reasoning

Before submission, store another revision through the existing draft flow. After
submission, pass completed/running task identities, landed ranges, retained work,
failed checks and the proposed outcome change to Planner. It must distinguish:

- Implementation correction with unchanged intent: use existing same-worker advice
  or retained repair; no replacement task or full new plan by default.
- Changed remaining work: produce linked replacements/follow-ups for affected
  unstarted work through existing controls where possible; retain finished and
  active work, history, source target and real dependency edges.
- A material change to active task intent: explicitly reconcile that task using
  supported controls. Current revision-1 tasks do not provide a general in-place
  specification revision mechanism. Do not mutate their stored specification or
  cancel unrelated tasks to imitate one.

Replan when a finding changes intent, assumptions, dependency structure or the
technical approach. A passing tool call, formatting correction or ordinary next
worker does not need another expensive planning turn. Honor a user policy that
all new plans go through Planner; this does not imply Planner runs per tool call.

Architect must also consult the strong role for substantive review/recovery
judgment it cannot make reliably. Calling Planner only at the beginning while
leaving every hard rejection/integration decision to an under-capable coordinator
does not implement the intended separation of reasoning and coordination.

## Keep the cost and reliability benefits measurable

Use current ordered market prices and exact measured tokens, regardless of
subscription or execution provider. Include Planner, Architect, optional reviewers,
workers, repairs, research calls and cache reads/writes where measured. Record
missing categories rather than inventing a total. Compare cost per integrated,
accepted feature and elapsed time, not Planner prompt size or call count alone.

Exercise the next real plan and a real review-driven correction. Compare with
existing relevant Architect-led trajectories as an observational baseline; workload
changes prevent a causal savings claim. Check task quality, unnecessary dependency
edges, admission-to-first-worker delay, independent work overlap, repeat questions,
manual interventions, review defects and retained-work reuse. Use a few real
rounds to tune the handoff; no new synthetic benchmark campaign or spend ceiling.

Acceptance observations should include an actual Planner interview, unchanged
stored-draft submission by Architect, a review-triggered return to the same Planner
when usable, preservation of running workers during replanning, and recovery from
reload without duplicated sessions/questions/tasks. Exact native model routes
and completed work—not message delivery alone—establish what ran.

The five current plan reviewers may be selected or run by default according to
`PlanReviewer.selection`; the extra final Readiness review also exists. Their
configured policy is unchanged by this assessment. Measure their cost before
adding a full reviewer suite to every strong-Planner handoff.

## Current decision

Do not implement the split. Architect retains frontier-level planning, interview,
orchestration and integration judgment. The user's intended Auditor uses a different
frontier model for adversarial review and fixes, returning findings, actions, check
results and remaining concerns for Architect's final judgment and tool calls.
The current registered Auditor is `opencode-go/muse-spark-1.3-contributor`, and the
existing workflow selects it for assigned audit/refactor tasks rather than requiring
an Auditor session on every Implementor result. Its prompt does include code review
and fixes. The desired model assignment and automatic review stage are not claimed
as implemented by this assessment.
The scheduler continues to own routine execution and state transitions. This
assessment makes no measured token-savings claim for the retained setup.
