# Native event subscriptions: research and decision

## Decision

Replace the two execution modes in `src/core/event-hub.ts` with one shared, type-filtered native subscription per event-type set. Keep `joinNativeEvents` as the fan-out entry point, live-provider handover, bounded deduplication and gap/resync notification. Remove the pair/every-copy selector and its environment variable after the single path passes handover and delivery tests. Do not replace this with a custom daemon or polling feed.

Pair mode was a performance optimization. Its objective—reduce duplicate host deliveries—is valid. Keeping every-copy permanently would preserve the duplication the optimization was intended to remove. The pinned host source supports a simpler single-subscription path; the pair's location-delivery experiment and permanent every-copy fallback are no longer necessary for that path.

## Source findings

- `src/core/event-hub.ts:joinNativeEvents` creates a process-wide hub keyed by sorted event types. Default `hub.all=true` gives every member a host subscription. `LAZERS_NATIVE_EVENT_PAIR=1` limits it to two distinct locations, with standby promotion and permanent every-copy fallback after a qualifying single-source event. It is not a second model route or scheduler mode.
- OpenCode 2.4.1, commit [`6f0514052a3c859894ad01bb14cc14dda1e44b96`](https://github.com/anomalyco/opencode/tree/6f0514052a3c859894ad01bb14cc14dda1e44b96): [`plugin/host.ts`](https://github.com/anomalyco/opencode/blob/6f0514052a3c859894ad01bb14cc14dda1e44b96/packages/core/src/plugin/host.ts) maps `event.subscribe({types})` to `bus.subscribe` with those definitions. [`bus.ts:local`](https://github.com/anomalyco/opencode/blob/6f0514052a3c859894ad01bb14cc14dda1e44b96/packages/core/src/bus.ts) scopes delivery only when `Location.Service` is ambient; without it, the stream is unfiltered by location. Typed subscriptions allocate one PubSub per subscription, preserving order across their types.
- [`plugin.ts`](https://github.com/anomalyco/opencode/blob/6f0514052a3c859894ad01bb14cc14dda1e44b96/packages/core/src/plugin.ts) executes `plugin.effect(host)` with Scope and logging context, omitting ambient Location. LAZERS' `event-hub.ts:run` consumes through `Effect.runFork`, not `runForkWith` with a Location. **Inference from this execution path:** one such native subscription spans locations. This conclusion is specific to the inspected version and invocation, not every use of OpenCode's internal bus.
- The [public server-plugin guidance](https://opencode.ai/docs/build/plugins/server/#events) distinguishes a plugin instance's `ctx.location` from the locations of sessions/events it receives and documents type-filtered subscription. Reuse that public surface.
- [OpenCode PR 58864](https://github.com/anomalyco/opencode/pull/58864) introduced native type filtering to reduce irrelevant subscriber wakeups. Its author measured CPU and latency improvements with many locations. Those are upstream type-filtering results, **not** a measured LAZERS pair-mode A/B. They support minimizing subscriptions and retaining native filters, not a numerical CPU claim for this change.

## Local observations

Heap diagnostics at `2026-11-28T22:41:40.143Z`, regular service PID 2924:

| Hub | Listeners / subscriptions | First-seen IDs | Duplicate deliveries | Fully delivered eligible events | Partial |
| --- | ------------------------- | -------------- | -------------------- | ------------------------------- | ------- |
| 1   | 2 / 2                     | 4,286          | 4,283                | 4,241                           | 0       |
| 2   | 2 / 2                     | 11,431         | 11,459               | 11,244                          | 0       |
| 3   | 5 / 5                     | 185            | 622                  | 137                             | 0       |
| 4   | 5 / 5                     | 33,992         | 119,301              | 33,091                          | 0       |

All four were every-copy; `singleSourceEvents=0`. These counters show redundant deliveries and no measured eligible partial delivery. They do not prove future delivery cannot fail, and they do not measure CPU savings. One subscription per existing type set would reduce this observed topology from 14 subscriptions to 4; that is a topology calculation, not an observed post-change result.

A passive 30-second public SDK observation (`1795906667766`–`1795906697769`) received 26 tool/usage events from Architect, review helpers and worker `ses_8dd3dbffba0143c285bfa2f620de7dc2` in its actual worktree. This confirms the public SDK global feed spans those locations; it is supporting evidence, not a replacement for the pinned in-process source analysis above.

The old-to-fixed-fold reload reproduction in `.cache/driver/repro-radar-legacy-event-handover.ts` showed:

- Every-copy replacement subscribed and stored a later event (source stamp 2 → 3).
- Pair mode retained the old same-location membership and never subscribed the replacement; stored stamp stayed 2 after an event with stamp 3.
- A longer observation found one stale reattach and two resyncs, not continuous retry churn. Do not describe this as measured sustained CPU load.

That is a lifetime/handover defect in the existing pair implementation, not evidence that reducing subscriptions is a bad optimization. LZ-300 separately repaired the default-mode fold-provider lifetime and has been integrated and observed in regular Desktop.

## Implementation and measurement

Use the existing hub and public native subscription, with one active live provider and the existing listeners. On provider loss, subscribe through a surviving provider and notify listeners of a possible gap so their authoritative reads converge. Dispose the last subscription when the last listener leaves. Handle same-location reloads and failures during handover; do not keep a dead member as the subscription owner.

Test cross-location delivery, same-location old/new generation handover, selected-provider departure, ended/failed streams, deduplication and final disposal. Remove the obsolete mode flags, pair probes/fallback-only state and references after these tests pass. Rebuild/reload the regular service and compare actual hub/subscription counts, matching worker/tool events, and measured CPU under a comparable active workload. Report measured resource change separately from subscription counts. Do not hold current work for another synthetic benchmark campaign.
