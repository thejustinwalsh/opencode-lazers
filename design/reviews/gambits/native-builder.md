# Gambit native Builder review

## Route and execution owner

The registered hidden `gambit-builder` agent is assigned through the existing Models agent-route
reader. Explicit initialization stores that exact provider/model/variant route on the durable run;
native session creation receives the same route. A missing route refuses versioned research, with
no Implementor, Architect, default-model or local-inference fallback. Builder permissions allow
read/search/research tools and deny writes, shell, delegation and `lz-*`.

The project core owns one `GambitService`, and the existing shared project scheduler advances it
after the normal runner tick. The service uses the runtime's `DelegatedAgentCapacity` admission
owner and its nonblocking native admission probe. It validates a live, unarchived Architect
parent in the same OpenCode project before inventory and immediately before creating a native
child. The existing project-instruction delivery projects the Builder's own keyed supplement;
the Gambit UI is a module under `src/gambits/` mounted into the existing Settings page.

## Visible lifecycle

Project settings start `off`. Only Initialize captures inventory, enables the chosen weekly policy
and records a queued run; plugin load/reload alone has no initialization effect. Registered RPC
methods expose status, initialize, retry, on-demand review and `weekly`/`off` controls. The UI
polls that API and shows the latest run state/error, inventory coverage and next review.

Run history is durable and XState-transitioned. Native child IDs and prompt IDs survive restart;
resumption checks the child and avoids duplicate prompt delivery. Capacity waits are nonblocking.
The no-parent weekly path records `deferred-no-parent` and advances the due date without holding a
capacity slot. Turning review off cancels a queued review or interrupts a running review. Builder
failure and cancellation retain any independently validated selections/candidates as partial
results; an empty unusable failure remains visible as failed/cancelled.

## Evidence and limits

`test/gambits/gambits.test.ts` exercises the actual `GambitService`, SQLite stores, project index
permission seam and `DelegatedAgentCapacity`; it verifies explicit-only startup, exact route
persistence, admission/release, immutable provenance without a score, RPC authorization, weekly
Off cancellation, restart recovery with partial provider failure, no-parent deferral and Builder
supplement delivery.

The native provider/model execution itself is not contacted in automated tests. The host adapter
uses the installed OpenCode V2 session/message APIs, while feature tests supply deterministic
native-session observations and replies. Citation URLs are required to be HTTPS and version-linked,
but an LLM's factual accuracy cannot be mechanically proven by inventory parsing; evaluations and
positive outcomes remain outside this initialization task.
