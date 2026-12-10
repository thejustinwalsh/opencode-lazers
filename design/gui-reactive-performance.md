# GUI reactive performance: churn must not become requests

The desktop GUI is reactive Solid bound to host state that the host re-emits freely:
session stores re-emit while sessions run, global stores re-sync, and slot inputs carry
fresh wrapper objects on re-render. Two confirmed defects came from the same shape —
a `createEffect` whose dependencies change with host churn, doing network work on every
re-run with no coalescing. Host churn at rate R became R (or R × candidates) requests
per second, in production, for days, invisible until the server log was counted.

This design names the shape, the two verified instances, the defenses, and the
detection technique that found both.

## The shape: churn-amplified effects

```tsx
createEffect(() => {
  // tracked: host state that re-emits on its own schedule
  const value = someHostStore.value        // new object identity per sync
  const client = props.client              // fresh wrapper per render
  ...
  onCleanup(startNetworkWork(value, client)) // teardown + rebuild per re-run
})
```

Every dependency identity change re-runs the effect. `onCleanup` tears the lease down
(the in-flight request aborts — the server logs HTTP 499, "client closed request"), and
the re-run restarts it immediately. Nothing coalesces; the request rate equals the
churn rate, multiplied by whatever work each re-run performs.

| Verified instance                                             | Work per re-run                                                                        | Production evidence                                                                                                                 | Fix                                                                                                                             |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Budget header ring (`src/budget/gui.tsx`)                     | Polling lease teardown + immediate restart                                             | 33,806 `lazers.budget/read` requests in two days, every one 499, none completing; ~1/s regular cadence while the desktop was active | `fix(budget): keep the header polling lease across host churn` — lease keyed by semantic state, PR #87                          |
| Review-attention poller (`src/projects/review-attention.tsx`) | Full poll: one RPC per candidate, all sessions plus up to 64 persisted stale locations | 13,256 `lz.projects/reviewAttention` requests in two hours (Dec 8), all failing; burst stopped exactly at the fix's merge time      | `fix(projects): deduplicate review-attention polling` — bounded poller, immediate query only for newly added candidates, PR #83 |

The budget instance was aggravated by a second defect: it cached `server.client`, while
the pinned host contract says to read `client`, `data` and `url` from a `ServerRef` each
time, because a restarted or re-authenticated server gets a new controller under the same
ref. Caching the wrapper turns every wrapper refresh into a lease rebuild.

## Defenses

1. **Key leases by semantic state, not wrapper identity.** A polling lease or event
   subscription is keyed by stable host objects (`ServerRef`, session keys, store
   paths) and the semantic gate (visible/active/enabled/connected, provider). Wrapper
   identities the host may recreate — clients, derived view objects — are not keys.
2. **Idempotent re-runs.** The effect computes the desired lease state and acts only on
   transitions: a gate flip, a key change, a provider switch. A re-run that finds the
   same semantic state is a no-op — it does not tear down, restart, or reset displays.
3. **Coalesce bursts.** Event-driven invalidation (credential, integration, connection
   events) is debounced: a trailing window with a maximum wait, never one request per
   event. A storm of events produces one refresh, not a stream.
4. **Read host getters fresh at the point of use.** `ServerRef.client` and friends are
   read inside the read/subscription closures, so a replaced controller is picked up
   without rebuilding anything.
5. **Bound the work set.** Poll live entities, not persisted history. The
   review-attention poller queried stale locations stored by earlier releases; the
   bounded poller observes live canonical projects only.
6. **Keep display resets off pure re-runs.** Resetting a loading/error display on every
   effect re-run flickers good state away; reset when the lease is created or released,
   not when the effect happens to re-run.

## Detection: count endpoint frequency

Both defects were found by counting server-log requests per endpoint, not by reading
code. The technique:

```sh
grep -oE 'http\.url=[^ ]+' ~/.local/share/opencode/log/opencode.log \
  | sort | uniq -c | sort -rn
```

Read the result with the status codes:

| Signature                                             | Meaning                                                                                                          |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Regular cadence (±10 ms), uniform 499, zero 200s      | Client-side abort loop: the client cancels every request before completion and restarts. Churn-amplified effect. |
| Burst that stops at a known time (a merge, a restart) | Churn- or version-driven, not timer-driven.                                                                      |
| Uniform 404 on an RPC the GUI calls                   | Version skew: the GUI bundle is newer than the running server, or the RPC was removed.                           |
| High count, healthy 200s, bounded rate                | Normal polling; check the rate matches the design (e.g. ≤ 1/min for the budget ring).                            |

HTTP 499 is the host's mapping of a pure client abort (`effect` `HttpServerError`:
"maps a pure client abort to a 499"). A stream of 499s on one endpoint is the client
admitting it is cancelling its own requests.

Corroborating signals: an event subscription recreated as often as the loop runs, a
display stuck on "Loading…", or a provider endpoint seeing load that no user action
explains.

## Storage hygiene: every growing table needs an exit

The waste half of this problem is storage. Retention (`src/retention/`) runs on a
7-day window for the kinds it covers and its runs are healthy. The gap found while
profiling: `code_review_files` and its side tables hold ~1.7 GB with no retention kind
and no deletion path in production code. Any new table that grows with activity needs a
retention kind or a deletion path at the time it is added; the dbstat size check
(`dbstat` grouped by table name) is the audit.

## Review checklist

For any GUI change touching `createEffect`, `onCleanup`, `event.subscribe`, `rpc(`, or
a timer:

- Which identities does the effect track? Which can the host recreate without a
  semantic change?
- On re-run, is in-flight work torn down? Is it worth tearing down?
- Can host churn convert into requests — at what rate?
- Is there a coalescing window between events and network work?
- Is the work set bounded to live entities?
- After the change, does the endpoint's log frequency still match its design rate?
