# Multiagent alignment fixes — 2026-11-30

## Current result

The four source findings in `anthropic-multiagent-alignment-20261130.md` are corrected in main (`c2970a42`, `4a851d7b`, `37d8dfa8`). Automata correction details and native checks are recorded in [its implementation record](automata/implementation.md).

| Finding                                                 | Correction                                                                                                                                                                                                                                                            |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host failures silently hold planning reviews            | `PlanningReviews.advanceAgent` preserves a redacted actionable reason and returns control. `tick` notifies Architect and retries existing children, using the same recorded session/input IDs. Successful continuation clears the reason.                             |
| Readable scope contradicts enforcement                  | `effectiveScopeModel` is shared by `RunnerStore.effectiveScope` and `taskInstructions`. Current exact protected-path releases appear as exceptions; unreleased glob paths remain protected. Narrowing removes revoked exceptions without rewriting the specification. |
| Reviewer prompt drops consequential cross-lens findings | `planning/shared.md` permits those findings in the existing output. Architect retains deduplication and judgment.                                                                                                                                                     |
| Grounding treats shared writes as prerequisites         | `agents/grounding.md` distinguishes required producer behavior from scope/integration conflicts and recognizes runtime serialization.                                                                                                                                 |

## Adversarial corrections

Initial review reproduced cancellation during create, obsolete errors from overlapping advancement, and prompt admission after cancellation with a lost acknowledgement. A final-stop failure was then found to be swallowed by the terminal-state guard. These were corrected before committing this increment.

`advance` now shares one in-flight operation per canonical database/project/review through `sharedInFlight`; plugin-location instances cannot settle ahead of an admission in flight. Entries release on success and failure.

`cancelled` is the child's final result and launch prohibition. The existing review remains unsettled while native stop fails or drains. `advanceOnce` reconciles that obligation after either admission outcome; background reconciliation reaches it after reconstruction. Stop errors remain visible through the reason and existing Architect notice. No new workflow state, table, timer, retry cap or proof gate was added.

`PlanningHost.stop` withdraws the exact untaken input and preserves a newer taken input. A cut-off taken turn drains through native reconciliation of the same ID, without another model step or moving descendants. Untaken input is never replayed; native move is used only when its actual descendant scope has no current work. Historical idle children do not block. `nativeHost.connected` exposes the existing connection/retry seam rather than creating another service/client path.

`PlanDrafts.abandon` awaits cancellation and permits an idempotent repeat on the same abandoned plan. Tasking retains its awaited cancellation path. Failed stop work stays separate from already submitted tasks.

## Checks

- Parent run: `bun test --timeout 120000` over planning review/host/tools/final/view-model and runtime-scope/task-instructions/scope-model tests: **120 passed, 0 failed**, 10 files, 764 assertions. Log: `/private/tmp/lz-foundation-final-tests.log`.
- `bun run verify`: **exit 0**, 122 existing warnings, no lint/type errors or read-policy failures. Log: `/private/tmp/lz-foundation-final-verify.log`.
- Independent implementer run over all planning plus native/input tests: **239 passed, 1 failed**. The Settings decision-model fixture also fails against the unchanged HEAD server source. Its decision function was not changed. Logs: `/private/tmp/lz-planning-cancel-obligation-tests.log`, `/private/tmp/lz-planning-server-baseline.log`.
- Embedded OpenCode 2.4.2 probe observed claim cleanup, old idle children, active foreign-worker survival, exact-input withdrawal and no replayed cancelled-prompt model calls. Durable source: `src/planning/host.native.probe.mjs`; command: `bun src/planning/host.native.probe.mjs`. Parent reran it after installing the pinned development-only SDK: all four assertions were true, cancelled-prompt model calls were 0, foreign/report model calls were 3. Log: `/private/tmp/lz-planning-final-native-probe.log`. This was not a Desktop/provider run.

Prompt fixtures establish that returned findings survive transport/storage; they do not establish improved model reasoning. No real-provider prompt evaluation or regular Desktop activation is claimed by these checks.
