# Subsystem guidance audit — 2026-11-30

## Diagnosis

The Automata candidate `00c90f5ca` reused the shared scheduler and XState, but supplied incorrect ownership and completion facts to them. The independent closure report is `/private/tmp/lz-automata-adversarial/claude-closure.md`; its native observations are attributed to that reviewer, not rerun by this audit.

| Defect                                  | Specific cause                                                                                                                                          | Required correction                                                                                                             |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Stop interrupts task workers            | `automata/host.ts: descendants` interprets `parentID` as control authority. `runner/worker-preparation.ts` also parents scheduler workers to Architect. | Exclude sessions owned by attempts, planning runs and integration reviews from Automata control. Keep their task/session links. |
| Run finishes before its final report    | `AutomataEngine.decideRun` sees shell exit before result admission. `automataHost.observe` can read a consistent but incomplete snapshot.               | Read native unconsumed jobs before execution/inbox facts; wait for result consumption, not just command exit.                   |
| Stop is lost after restart              | `finishStop` records cancellation while `halt` still reports `cutOff`; the remaining obligation lives in `wakeable`, a process-local set.               | Keep durable `stopping` until the native claim and own pending inputs/jobs settle.                                              |
| Stop interrupts newer work              | `halt` interrupts session-wide activity without binding it to the current input.                                                                        | Preserve later human input and other controllers' notices; stop only this run's work.                                           |
| Panels fail in retained scratch folders | `resolvePanelProject` selects the execution folder; `callerSession` checks that folder's project identity.                                              | Route to the stored owner and authorize through stored run/session linkage. Metadata routes; it does not authorize.             |

`lifecycleTransition` validates legal transitions; it cannot validate the external facts used to choose them. These findings do not establish a need for more acceptance gates or another scheduler.

The tests missed protocol boundaries. `FakeHost` does not reproduce command exit → unconsumed job → input admission → final reply, or native durable restart claims. A same-engine restart test retained `wakeable`. `continuedAt` also classified arbitrary in-turn synthetics as foreign input and used a timestamp cutoff to decide control; native instruction-message and equal-timestamp regressions require producer/input identity. The earlier background walkthrough used Stop, so it did not test natural completion. The existing native APIs and ownership tables were available; the adapter reconstructed an incomplete subset. `runner/native-input.ts: isNativeInput` already distinguishes instruction context and token-limit continuation notes; the candidate’s separate synthetic-message classifier did not compose that existing behavior. `retainedNativeInputID` already uses host cursor order across compaction rather than timestamps. These are specific reuse points, now named in runner guidance. No evidence establishes malicious intent or whether the implementor skipped versus misunderstood instructions.

## Directory coverage

Before this change, `src/` contained no `AGENTS.md`. The files below give nearest-owner pointers and subsystem-specific rules. Nested helper directories inherit their parent; extra files cover distinct workspace, integration-review, cleanup and mutation lifecycles. Source relocation is not required for this correction.

| Directory              | TS/TSX files | Guidance                         |
| ---------------------- | -----------: | -------------------------------- |
| `src/agents`           |            7 | `src/agents/AGENTS.md`           |
| `src/automata`         |           43 | `src/automata/AGENTS.md`         |
| `src/audit`            |           97 | `src/audit/AGENTS.md`            |
| `src/budget`           |            6 | `src/AGENTS.md (inherited)`      |
| `src/code-review`      |          252 | `src/code-review/AGENTS.md`      |
| `src/context`          |           15 | `src/context/AGENTS.md`          |
| `src/core`             |           23 | `src/core/AGENTS.md`             |
| `src/details`          |           11 | `src/AGENTS.md (inherited)`      |
| `src/diagnostics`      |            7 | `src/AGENTS.md (inherited)`      |
| `src/events`           |            4 | `src/AGENTS.md (inherited)`      |
| `src/fixtures`         |            1 | `src/AGENTS.md (inherited)`      |
| `src/guidance`         |            3 | `src/AGENTS.md (inherited)`      |
| `src/host-sessions`    |            7 | `src/host-sessions/AGENTS.md`    |
| `src/managed-usage`    |           11 | `src/AGENTS.md (inherited)`      |
| `src/models`           |          138 | `src/models/AGENTS.md`           |
| `src/observability`    |            7 | `src/AGENTS.md (inherited)`      |
| `src/personas`         |            3 | `src/AGENTS.md (inherited)`      |
| `src/planning`         |           54 | `src/planning/AGENTS.md`         |
| `src/progress`         |           38 | `src/progress/AGENTS.md`         |
| `src/projections`      |            5 | `src/projections/AGENTS.md`      |
| `src/projects`         |           46 | `src/projects/AGENTS.md`         |
| `src/radar`            |           51 | `src/radar/AGENTS.md`            |
| `src/recovery`         |           28 | `src/recovery/AGENTS.md`         |
| `src/retention`        |           21 | `src/retention/AGENTS.md`        |
| `src/review`           |            2 | `src/AGENTS.md (inherited)`      |
| `src/runner`           |          303 | `src/runner/AGENTS.md`           |
| `src/storage`          |            5 | `src/storage/AGENTS.md`          |
| `src/streams`          |           62 | `src/streams/AGENTS.md`          |
| `src/studies`          |            6 | `src/AGENTS.md (inherited)`      |
| `src/tasks`            |           90 | `src/tasks/AGENTS.md`            |
| `src/trajectory`       |           29 | `src/trajectory/AGENTS.md`       |
| `src/trajectory-panel` |           19 | `src/trajectory-panel/AGENTS.md` |
| `src/transcript-meta`  |            4 | `src/AGENTS.md (inherited)`      |
| `src/verification`     |           23 | `src/verification/AGENTS.md`     |
| `src/webgpu`           |           87 | `src/webgpu/AGENTS.md`           |

There are **28 source guidance files, 1642 words total**; each subsystem loads its applicable ancestors, not every subsystem's file. `scripts/AGENTS.md` adds bundle/release pointers, including the GUI plugin’s `outFile` override. `src/automata/AGENTS.md` names the shared Stop/input ownership helpers and pinned native tests. Its 70 words replace the earlier candidate guidance; it contains no review history.

Distinct nested guidance: `runner/plan-workspace`, `runner/integration-review`, `runner/cleanup`, `audit/test-quality`. All other nested directories inherit. `details`, `review`, `fixtures`, `personas`, `guidance` and `studies` need no duplicated lifecycle policy. `budget`, `managed-usage`, `observability`, `events`, and `transcript-meta` inherit host/data rules and retain their existing typed contracts.

Historical snag coverage: current-authority recovery and integration (`runner`); cancelled/uncertain admission (`planning`); wrong worker scope (`tasks`); reload/provider lifetime (`core`); missing startup tables (`storage`); cursor/scroll races (`streams`, `code-review`); CPU/GPU and WASM lifetime (`webgpu`, `audit`); incomplete tracking (`progress`, `trajectory`); market identity/effort (`models`); worktree settings (`projects`); cleanup (`retention`, `verification`); live panel projection (`radar`, `trajectory-panel`).

## Guidance constraints

`src/AGENTS.md` states only cross-subsystem host boundaries. Subsystem files name concrete owners and failure-sensitive behavior. Root formatter, Git, pricing and XState instructions are inherited rather than copied in full. History and evidence stay in this report. These repository files assist source work; they are not new packaged agent system prompts.

A misleading `progress/session-owners.ts` comment was corrected: assignment caching supports attempt attribution, not eligibility for all-agent native capture. This is documentation only; capture behavior did not change.

## Remaining checks

Automata corrections and native regression checks are in progress in `feat/automata`; this audit does not close them. Main’s associated cancellation/scope corrections pass 120 relevant tests and `bun run verify`; the durable pinned-native planning probe confirms claim drain, preserved foreign workers and zero cancelled-prompt model calls. The existing runner's unloaded-location inventory assumption also needs a targeted native check before broadening its isolated-worktree semantics; the Automata reproduction alone does not prove every runner path fails. No new blocker or gate is added for that investigation.
