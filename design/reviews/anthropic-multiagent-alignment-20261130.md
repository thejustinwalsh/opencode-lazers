# Anthropic multiagent alignment review

Reviewed 2026-11-30 against main `8b97e3fc9`. Read-only source, existing tests and production SQLite reads; no dispatch, live writes, builds, reloads or process changes. Only this report was written. The external operator/Side Piece Claude harness is outside the product prompt boundary.

## Research claim and limits

[Anthropic, _Patterns and problems in emerging multiagent systems_](https://www.anthropic.com/research/multiagent-systems), August 13, 2026:

- Independent vulnerability search parallelizes well. A coordinating swarm found more vulnerabilities, but searched wider and spent more tokens; restricting comparisons to core directories made token efficiency comparable. This is not evidence for a universally better swarm architecture.
- In 12-hour game-building experiments, dependency-heavy cooperation was harder. Prescribed roles and CEO hierarchy changed little; newer models sometimes achieved throughput by avoiding shared files. Merged work and shared-code contribution matter alongside activity. Product quality remained poor.
- Similar contexts/models can correlate mistakes. Queue agents flooded admission with polling. Hidden-profile experiments showed decisive private facts being lost; source skepticism alone did not solve this.
- Deliberately incompatible migration objectives produced destructive competition. These adversarial conditions do not establish hostile intent in ordinary LAZERS workers.
- These are early, model- and environment-specific experiments, not a controlled evaluation of LAZERS or a prescription for coding-task decomposition. Context transmission also has material cost.

Engineering implications below are this review's inferences, tested against LAZERS source rather than imported as research conclusions.

## Alignment

| Concern                                | Current main                                                                                                                                                                                                                                                                                           | Assessment                                                                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Clear authority and useful task slices | `src/architect.md:37` defaults to a feature, keeps tests/fixes with its worker, and splits for independent value, useful parallelism or material risk. `src/runner/roles.ts:295` retains normal tools but reserves coordination to Architect.                                                          | Keep. Bounded worker delegation is appropriate here; a peer swarm is unnecessary.                                                                 |
| Actual concurrent work                 | `PlanStep.step`, `src/runner/plan-step.ts:665`, selects disjoint eligible work; `dispatchSelectedRunnerCandidates`, `src/runner/capacity/runner-dispatch.ts:12`, prepares concurrently with ordered admission.                                                                                         | Confirmed implementation, plus two concurrent native task attempts in the database snapshot.                                                      |
| Resource coordination                  | `SchedulerCoordinator`, `src/runner/scheduler-coordinator.ts:39`, shares one process timer and non-overlapping drains. `DelegatedAgentCapacity.waitForAdmission`, `src/runner/delegated-agent-capacity.ts:817`, waits on capacity events.                                                              | Keep centralized admission and release/settings wakes. No per-worker admission polling daemon is needed.                                          |
| Dynamic dependencies and cancellation  | `planWorkDecision`, `src/runner/plan-machine.ts:48`, prioritizes dispatch/working siblings before failures. `PlanFinish.finish`, `src/runner/plan-finish.ts:258`, rechecks current inputs after awaits.                                                                                                | Scheduler-hardening corrections are integrated in main, not outstanding historical defects. See `design/reviews/scheduler-hardening-20261130.md`. |
| Independent review and integration     | `reviewPrompt`, `src/runner/integration-review/execution.ts:58`, requires fresh code/behavior inspection and actual selected checks. `prepareReviewLanding` and `requireIntegrationReviewIn`, `src/runner/integration-review/gate.ts:44`, bind the landing to reviewed participants.                   | Keep Architect judgment, Auditor independence and recoverable useful changes. An accepted worker report alone does not land code.                 |
| New evidence and recovery              | `evaluateRules`, `src/recovery/detector.ts:24`, reports concerns without stopping workers. `lz-checkpoint-recovery-worker`, `src/recovery/tools.ts:204`, steers the exact retained worker.                                                                                                             | Keep current authority, observed failures and exact worker binding. Planning prompt exceptions below need correction.                             |
| Context and observability              | `lz-get-task`, `src/tools.ts:418`, supplies task/advice/map/source in one read; `ProjectIndex.taskContext`, `src/context/index.ts:149`, checks permission and reads current source. `recordToolHook`, `src/progress/recorder.ts:2247`, records all-agent tool calls before filtering attempt progress. | Keep current source access and existing ledgers. The frozen map is explicitly orientation, not current behavioral evidence.                       |

## Ranked gaps

### 1. P1 — Planning host refusals can become silent, endless running reviews

**Confirmed control-flow counterexample; not an observed production outage.** Input: a planning child is missing and the host repeatedly rejects `create`, or a host call keeps failing before any native terminal outcome exists. `PlanningReviews.advanceAgent`, `src/planning/reviews.ts:263`, catches every exception and records nothing. `startRun` (`:296`) repeats the operation; `allSettled` (`:254`) cannot settle a `starting` run. `run` (`:206`) continues polling, holding the caller. `agentOf`, `src/planning/view-assembly.ts:112`, displays `starting` as running and suppresses its reason.

A no-I/O injected-host probe called the real `advanceAgent` three times with `observe -> {found:false}` and `create -> throw Error(...)`. Output: `createCalls:3`, `runState:"starting"`, `runReason:null`, no returned exception. No permanent-vs-transient classification is preserved. This is separate from healthy quiet work, which must remain allowed.

The background participant (`src/planning/server.ts:181`) calls the same `tick -> advance -> advanceAgent` path; after restart it repeats the failure rather than exposing it. Explicit abort/cancel and `cancelForPlanning` on abandonment/tasking (`src/planning/reviews.ts:469`) are exits. The defect is absent automatic error visibility/recovery, not an inescapable state under every possible command.

Reproduce from this checkout (no files or services written):

```sh
bun -e '
import { PlanningReviews } from "./src/planning/reviews.ts";
const run = {id:"r",reviewId:"v",agent:"critic",attempt:1,state:"starting",sessionId:"ses-test",startedAt:1};
let calls = 0;
const reviews = new PlanningReviews({
  store:{runs:()=>[run]},
  host:{observe:async()=>({found:false}),create:async()=>{calls++;throw Error("Host refused create");}},
  title:()=>"review",now:()=>2,
} as any);
const review = {id:"v",selectionJson:JSON.stringify({directory:"/repo",parentSessionID:"owner",agents:[{agent:"critic",source:"all"}]})};
for(let i=0;i<3;i++) await (reviews as any).advanceAgent(review,"critic");
console.log({createCalls:calls,state:run.state,reason:(run as any).reason??null});
'
```

**Smallest correction:** retain the native error and expose a useful repair/retry outcome when refusal is conclusive. Preserve current session/input identity and observation-based recovery for uncertain admission; do not add a deadline, retry cap, replacement model or worker. Extend the existing planning run/error presentation and XState transitions as needed, rather than adding another supervisor.

**Meaningful checks:** explicit create/prompt refusal is visible and cannot masquerade as productive running; a transient lost response re-observes/reuses the same child and input; fixing the cause allows continuation; a healthy silent child is not interrupted. Extend `src/planning/reviews.test.ts` and the existing native-loop work in LZ-323. LZ-323 was running in the snapshot; its current objective establishes test coverage, not delivery of this repair.

### 2. P2 — Worker scope text can contradict the current authorized scope

**Confirmed output counterexample.** Input: original protected path `src/secret.ts`, followed by an additive amendment explicitly authorizing that exact path. `RunnerStore.effectiveScope`, `src/runner/store.ts:3702`, derives `released`; `classifyChange`, `src/runner/scope.ts:125`, accepts the path. But `taskInstructions`, `src/tasks/instructions.ts:94`, still renders it under “Protected (do not touch)” and states protected paths are off limits; `:105` also lists it as authorized. A direct pure-function probe produced both instructions while `classifyChange` returned `in-scope`.

**Smallest correction:** render the current effective scope and explicit protected-path exceptions consistently from the existing authority. Preserve protection of every other path, including the remainder of a protected glob. Do not rewrite the immutable specification or create a new authorization receipt.

**Meaningful checks:** the readable initial/refetched task and delivered amendment agree after an exact release; glob protections retain all unreleased paths; narrowing and reload preserve the same result. Existing LZ-312 already owns `src/tasks/instructions.ts`, scope delivery and current guidance. Incorporate this case there, rather than submitting another task. Its stored acceptance covers current scope, unchanged history, exact attempt binding and deduplicated continuation context; it was blocked, not integrated, in the snapshot.

### 3. P2 — Specialization instructs reviewers to discard potentially decisive evidence

**Confirmed prompt instruction; missed-defect frequency is unmeasured.** Input: one reviewer encounters a material, source-backed fact outside its lens. `src/planning/shared.md:3` explicitly tells it to drop that finding rather than forward it. The five independent reviewers receive different instructions and can inspect different source; another reviewer is not guaranteed to encounter that fact. The final pass is Readiness only (`src/planning/tools.ts:415`).

There is no runtime field-based censorship: `PlanningReviews.settle`, `src/planning/reviews.ts:422`, retains findings an agent actually returns. Consequently this is a prompt-level loss path, not evidence that stored findings were deleted. No real missing finding was demonstrated in this review.

**Smallest correction:** retain each reviewer's focused job, but permit a concise consequential cross-lens observation in the existing findings output. Architect can deduplicate and judge it. No peer conversation, extra review pass or new report format is required.

**Meaningful check:** use a small plan/code evaluation where only one reviewer encounters a decisive cross-lens fact; confirm it reaches Architect without displacing that reviewer's assigned checks. Also inspect ordinary reports for duplicate/noisy findings. A prompt string test alone cannot establish model behavior.

### 4. P2 — Grounding can mistake write conflict for a semantic dependency

**Confirmed instruction inconsistency; unnecessary runtime edge not demonstrated.** Input: two independent feature tasks both touch a registration file, with explicit integration order and runtime scope serialization. `src/planning/agents/grounding.md:12` categorizes two units writing one file “with no order” among unstated dependencies. Architect instead says shared registration/schema files alone are not dependencies (`src/architect.md:99`); Critic also asks for the concrete producer behavior/API (`src/planning/agents/critic.md:9`).

**Smallest correction:** make Grounding distinguish required producer behavior from a scope/integration conflict and recognize existing runtime serialization/integration order. Keep required edges. Use narrower honest scopes or combine tightly coupled work where useful; do not weaken overlapping-write protection wholesale.

**Meaningful check:** an independent same-registration-file pair is reported as a conflict to compose, without a fabricated prerequisite; a real API producer/consumer still requires an edge. Inspect the resulting graph and actual concurrent execution, not task count.

## Observed queue and what needs measurement

Read-only database snapshot around 05:09–05:19 UTC on 2026-11-30:

- LZ-323 and LZ-316 had running isolated attempts. Project setting `limit` was **3**; it was not changed. LZ-317's current wait named LZ-316's reservation. Their authored scopes overlap in `src/context`, registration, schema installation and server build wiring. This establishes a scope wait, not that the overlap is unnecessary. LZ-318/LZ-319 had prerequisite waits. LZ-322's assembled-release prerequisites are not evidence of over-decomposition.
- Across 81 recorded worker map deliveries, mean map size was 21,876 tokens and mean available source-context size 11,170 tokens; largest map was 29,250. These are delivery measurements, not per-request paid-token overhead. Repeated-prefix cache reuse and retrieval saved by the map must be counted before changing it.
- The database held only four planning reviews, two final passes. Five-reviewer defaults are an explicit owner choice (`src/planning/tools.ts:373`), not a defect to remove from this sample. Measure unique actionable findings, changes caused, cache/input/output usage and end-to-end completion against comparable task classes before changing selection.

Measure eligible-but-waiting time by actual cause, preparation/admission latency, useful worker overlap, accepted-to-reviewed-to-integrated delay, repair recurrence and final behavior. Existing transitions, admissions, usage, `repo_map_deliveries` and all-agent `native_tool_calls` supply most inputs. Do not infer missing Auditor activity from attempt-only `runner_progress`. Do not substitute number of spawned workers, commits or passing mocked paths for integrated behavior.

LZ-323's native provider/session/tool-loop qualification remains important. Current scheduler-hardening tests intentionally use a scripted `RunnerHost`; the existing report explicitly limits those claims. That is an acknowledged validation boundary, not grounds to reopen already repaired cancellation/cleanup defects.

## Candidate and design boundaries

**Automata is unintegrated.** Main has no tracked `src/automata` implementation. Inspected `/Users/tjw/Documents/ChatGPT/opencode-lazers.worktrees/automata-opus` around `153b65f75`; it advanced to `1d3da977f` during this review. Candidate `AutomataHost.observe` now inventories owned session-family activity; `AutomataEngine.halt` stops its own activity, and on-demand Architect placement uses the owning project plus scratch space (`src/automata/engine.ts:241` in that worktree). These are source observations, not a new live qualification or closure of its separate adversarial review. Do not report earlier candidate defects as shipped main behavior.

The artifact Automata prompt is a new product prompt, not the external Opus CLI's controlling prompt. The user explicitly chose available-information decisions, no questions and consequential decisions in the report; `design/reviews/automata-adversarial-20261130.md:143` records that choice. Preserve it. Architect runs retain ordinary interview guidance.

Gambits remain proposed/worker work: `design/gambits.md` explicitly labels itself a proposal. Neither recurring learned guidance nor the queued Builder/delivery/evaluation tasks establish shipped selective-memory behavior. Assess their benefit from completed outcomes when implemented.

## Verification

`bun test --timeout 120000 src/planning/reviews.test.ts src/tasks/instructions.test.ts src/runner/scheduling-selection.test.ts src/runner/capacity/runner-dispatch.test.ts`: **31 passed, 0 failed**. These existing tests pass alongside the two counterexamples; they do not cover those cases. Counterexamples used direct imports and injected data/host behavior without disk or live service writes. No inference/model evaluation or live Desktop walkthrough was performed. `bun run verify` was not run because its automatic fixes would violate this read-only source review.

No P0 was established. The proportional priority is visible planning-host failure recovery, then consistent current instructions and focused prompt corrections—not another orchestration engine, arbitrary caps, acceptance ceremonies or historical proof gates.
