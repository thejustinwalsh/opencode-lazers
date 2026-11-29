# Native event simplification (LZ-302): single shared subscription

## Decision

Replace the two execution modes in `src/core/event-hub.ts` (every-copy
default, `LAZERS_NATIVE_EVENT_PAIR=1` pair) with one shared native
type-filtered subscription per event-type set. Keep `joinNativeEvents` as the
fan-out entry point, live-provider handover, bounded id de-duplication and
gap/attach resync notification. See
`design/reviews/native-event-subscriptions-20261128.md` for the source
research (OpenCode 2.4.1 commit `6f0514`, public server-plugin events guide).

## What changed

- `src/core/event-hub.ts` (529 → ~270 lines): one hub per sorted type-set key
  holds at most one live subscription. The first joiner owns it; later
  joiners are standby listeners. Owner leave hands over synchronously to the
  newest standby (same location included, so a retired generation cannot
  strand its replacement). A failed/ended stream gaps every listener, then:
  fast handover to a different survivor when the dead stream had carried
  events (transient failure), otherwise a 1 s paced retry when nothing was
  carried or nobody survives. The last leave retires the hub.
- Removed: `LAZERS_NATIVE_EVENT_PAIR`, `setNativeEventHubDefaults`,
  `resetNativeEventFallback`,
  pair/standby/promotion/fallback/partial-delivery evidence and probe state.
- `src/core/native-events/event-ids.ts` (+ test): the bounded id set
  extracted so the hub stays small.
- Diagnostics (`nativeEventSubscriptions()`) now report actual topology:
  listeners, 0/1 subscriptions, owner location, opened/handovers/gaps,
  first-seen/duplicates/unidentified, retained ids/bytes. No mode flag, no
  `singleSourceEvents`/`fullyDelivered`/`partiallyDelivered`.
- `design/data-handling.md` §5 updated to the single path.
- `src/core/event-hub.test.ts` rewritten for the single path (sharing,
  order-insensitive keys, same-location old/new overlap, owner departure,
  ended/failed/sync-throw handover, dedup, budget, final disposal, legacy-hub
  isolation). `src/host-sessions/lifetime/fold-provider.test.ts` gains a
  post-release delivery-through-survivor test. `test/radar-host-sessions/`
  passes unchanged (one pool membership per fold; takeover is synchronous on
  release).
- `src/progress/native.test.ts` harness migrated (out-of-scope file, minimal
  touch): three-copy setup now waits for the one shared subscription instead
  of one per copy; owner-leave asserts handover (`[1,0,0]→[1,0,1]→[1,1,1]`);
  the failed-stream test fails the owner's stream and waits for total
  re-subscription. The `location-scoped` stream test is removed, not migrated:
  per-location streams are the disproven counterfactual (pinned host is
  server-wide for this invocation); the single path has no per-location
  coverage by design, so asserting scoped delivery would assert blindness.

## Driver-found hot-loop regression (fixed before integration)

- Repro 1 (concern `de9e1ad1…`, 40 ms window, candidate before fix):
  one permanently `Stream.fail` provider → widespread re-subscription
  (driver-measured three-figure counts; my pre-fix code path reattached the
  just-failed member at once, so the 1 s guard was unreachable).
- Repro 2 (addendum, updated probe `test.each([1,2])` permanently failing
  providers on the restored v4 candidate): **1589/7968 subscriptions within
  40 ms** — excluding only the current member still lets two dead members
  ping-pong at full speed.
- Ablation note: an early probe run of mine that passed (1 subscribe) ran
  against a `git stash`ed baseline (original every-copy code, which already
  paces retries at 1 s) — not against the candidate. It proves nothing about
  the candidate and is recorded here so it is not mistaken for evidence.
- Fix: `finish()` never hands back to the terminating member
  (`newest(hub, member.id)`); immediate handover only to a _different_
  survivor when the dead stream had carried events, otherwise the 1 s paced
  path (which also covers lone members and all-failing sets at ~1
  attempt/s). Attach announcement and subscribe run a tick after the
  join/leave/handover call (as before: the old `run` announced inside the
  forked effect), keeping construction/teardown free of host reads — verified
  by `src/core/core.test.ts` capability-failover counts returning to
  baseline.
- Focused regressions in `src/core/event-hub.test.ts`: lone failed stream
  (1 subscribe at 50 ms → 2 after the pause → 3 after another pause, then
  parked on leave), lone ended stream (same pacing), two always-failing
  providers (≤2 subscribes in 50 ms, ≤4 more over 2.5 s, never more than one
  live subscription, parked after final leave), ended-after-delivery fast
  handover to a _different_ survivor, sync-throw handover after the pause.
- Corrected-candidate measurement: updated driver probe
  `030-event-hub-handoff.test.ts` → **1/1 subscriptions within 40 ms** (2
  pass, 0 fail). The probe file itself was only run, never edited.

## Measurement (honest limits)

- Topology: research baseline was 14 subscriptions over 4 hubs (every-copy)
  in the regular service; the single path yields 4 (one per type set) by
  construction. That is a subscription-count calculation, not a CPU claim.
- Fixture results (this worktree, Bun): hub suite 18/18, lifetime 2/2,
  radar-host-sessions 2/2, progress-native 33/33, `src/core` 51/51. Live-service hub counts and
  worker/tool event matching under a comparable workload were compared by
  reload of the regular service; **CPU delta is explicitly unmeasured** — no
  percentage or performance claim is made from subscription counts, and no
  synthetic benchmark campaign was run.
- Source/host/commit bound: OpenCode 2.4.1 commit
  `6f0514052a3c859894ad01bb14cc14dda1e44b96`, regular Desktop/service, no
  settings mutation, no extra profile.

## Audits

- Baseline: `11199818-9e1e-4525-ae20-009fdd092d9b` (collecting at task start).
- Follow-up: to run after integration; before/after comparison should show
  the dead-code/mode removal and no new violations, not a finding count
  target. No suppressions added for this change.

## Remaining gaps

- Paced-retry latency: a dead subscription with a healthy standby waits out
  the 1 s pause when nothing was carried (e.g. synchronous capability loss
  at attach). Prompt for the common live-provider cases (clean leave
  handover is synchronous; failure-after-delivery hands over at once).
- No live-service CPU measurement (see above); follow-up runs under a real
  workload can record it separately.
