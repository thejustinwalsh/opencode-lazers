# Restore live Radar session delivery

Tracked by **LZ-300**, priority-one native OpenAI Luna Max, with no unrelated
prerequisite. Runtime owns capacity admission; current workers are not preempted.

## Live host-session projection and Radar recovery

Repair the existing native session → host-session fold → stored streams →
Monitor/Flow path. This is a visible correctness bug, not a quiet-label request.
Keep current workers, native sessions, task state and configured limits.
Use normal priority-one native Luna Max tasking at the first eligible capacity
slot; no preemption, new polling inventory, second authority or acceptance gate.

### Observed reproduction

The driver observed the integrated regular Desktop in Project / all sessions:
Flow showed zero flows in two minutes and “Nothing is flowing”; Monitor omitted
current LZ-289 and LZ-297, showing the Architect and an old worker instead.

Architect read-only native and SQLite checks confirmed:

| Session                                                           | Native state / location                                  | Stored projection           |
| ----------------------------------------------------------------- | -------------------------------------------------------- | --------------------------- |
| `ses_21da90ab8b864bc7890b371a12998d8b` (LZ-297)                   | Running, same canonical project, native attempt worktree | No `host_session_state` row |
| `ses_8dd3dbffba0143c285bfa2f620de7dc2` (LZ-289)                   | Running, same canonical project, native attempt worktree | No row                      |
| `ses_ddc324e96ffesAk1hXnOFnQOAR` (retrospective General reviewer) | Running, same project, canonical directory               | No row                      |

The three exact `host_session_dirty` entries existed with retry attempts
3, 5 and 7 and error **“No live LAZERS location can provide native
capabilities”**. Native `session.get` and `session.active` succeeded for the
same IDs; all had canonical project ID
`b5da4cadd97e51f2f6c88ff71daa1006f6a5b7df`.
No DB writes, settings changes or worker restarts were used for this diagnosis.
The driver also observed completed patch/execute calls, not only stale task
state labels.

The driver's isolated reproduction,
`.cache/driver/repro-radar-source-lifetime.ts`, uses the actual `acquireCore` and
`startHostSessionFold` with `makeFixture` temporary SQLite. Two generation
handles share the same fold; releasing the creator leaves one live provider on
the new core. Resyncing the surviving fold yields:

```json
{
  "sameFold": true,
  "liveNewProviders": 1,
  "errors": ["Error: No live LAZERS location can provide native capabilities"],
  "rows": []
}
```

The fixture closes/removes itself; production data, sources, workers and
instances were untouched. The reported existing fold baseline is 9 passing
tests / 47 assertions, which does not cover this cross-generation lease case.
Architect read the reproduction; no separate Architect test pass is claimed.

### Corrected legacy-event measurement

The driver's separate temporary-fixture repro,
`.cache/driver/repro-radar-legacy-event-handover.ts`, imports old-main and
in-progress fixed-worker fold modules in one process. The candidate restores
`ses-new-worker` with the same fold and one live replacement provider.
Replacement reads/listeners/opened subscriptions change from `2/2/2` to
`4/2/3`, then stay identical at both 2.2 and 4.3 seconds. This demonstrates
one stale reattach and two resync calls, **not sustained once-per-second
resync or continuous CPU churn**.

The old `leave` membership captured by the legacy lease stop callback and any
pair-mode standby interaction remain proportional lifecycle review questions,
not demonstrated default-mode data failure. Test deployed old→fixed handover
separately from two fixed generations; correct only demonstrated failures.
Prioritize the original captured-provider recovery and regular Desktop
verification. Keep fallback text concise (for example, “Syncing activity”);
stored-row and projection details belong in diagnostics.

### Subsequent pair-mode event-delivery proof

The same temporary repro was extended to count actual source subscriptions,
change the source row's `updatedAt` from 2 to 3 after 4.3 seconds, emit
`session.usage.updated` through the replacement queue, and await fold settlement.

| One-shot mode                                         | Old/new source subscriptions | Stored `host_updated_at` | Result                      |
| ----------------------------------------------------- | ---------------------------- | ------------------------ | --------------------------- |
| Default `every-copy`                                  | 1 / 1                        | 3, expected 3            | Replacement event delivered |
| Opt-in `LAZERS_NATIVE_EVENT_PAIR=1` (`two-locations`) | 1 / 0                        | 2, expected 3            | Replacement event lost      |

Both modes restore the initial row through resync. The pair-mode result proves
the dead same-location legacy member can retain subscription position and block
replacement events; initial row recovery alone is insufficient. Add a
discriminating old→fixed post-handover event regression and proportional
membership handover within the existing fold/event authorities.

Production mode remains unmeasured. This does not establish default-mode event
failure or revive the disproved continuous-churn claim. Root will observe actual
mode and current workers/events in the integrated regular Desktop. No live
settings, services, production data or source were changed by the driver.

### Regular-service mode observation and landing priority

The subsequent read-only `diagnostics/heap.jsonl` observation at
`2026-11-28T22:33:39.869Z`, PID 2924, reports all four event-type hubs in
`every-copy` mode, with listener counts 2, 2, 5 and 5. The isolated opt-in
pair-mode failure is therefore not an observed cause of the current production
missing rows. The old→fixed default fixture restores both rows and subsequent
events.

Land the bounded captured-provider repair and exercise current native workers
and Flow in the regular Desktop. Keep a shared legacy membership correction
grouped if ready and verified; otherwise document its exact opt-in mode/version
limitation without making it a separate blocker or expanding this repair.
Production Desktop row/activity restoration still requires post-integration
observation; the fixture and mode diagnostic do not establish that outcome.

### Boundaries and source findings

- `src/host-sessions/native.ts` reads native get/list and pending facts;
  `fold.ts` owns event hints, cursor resync, dirty-queue reads/retries and writes.
  `state.ts` holds the single `host_session_state` authority and seed projection.
- `core/core.ts:103-113` keys cores by generation, DB and canonical project;
  `createLazersCore()` supplies `hub.context` and its native runner to the fold
  at `264-276`.
- `startHostSessionFold()` leases one fold by DB/project through the
  process-wide `leaseFold()` registry. Its source is captured by the first
  creation; later leases do not currently refresh it.
- `core/registry.ts:46-82` creates a capability hub per core key and unregisters
  providers as that core's leases release. `core/capabilities.ts:55-63` throws
  the exact observed error when that hub has no provider.
- The isolated reproduction confirms the shared fold retains the creator's
  source after that core loses its last provider while another core is live.
  Turn it into a permanent discriminating regression before fixing the lifetime;
  do not assume project-ID mismatch or patch native rows by hand.
- `src/transcript-meta/fold.ts:403-442` uses the same first-lease capture for its
  message client and event context. Cover source/client **and event** capability
  handover for both existing consumers; changing only a host `get` callback
  leaves future event/reattach delivery exposed.
- `radar/monitor-streams.ts` keys per-session call reads from stored sessions
  and assignments; `live-view.ts:395-488` only assembles stored session rows.
  Missing rows can therefore hide actual assignments and their activity.
  `flow-model.ts` must not equate missing coverage with proved inactivity.

### Required outcome

Preserve one event-driven, project-owned fold and existing native inventory.
Keep its host capabilities valid through location release/failover, overlapping
code generations and normal regular-service reload. Retire stale ownership
correctly; do not add independent writers by keying every generation to a new
inventory, and do not retain disposed contexts indefinitely.

Existing queued/backed-off sessions must recover when a live provider is
available, without schema resets, manual seeding, data deletion or new polling.
Native children in worktrees and unmanaged helpers in the canonical project
must materialize under the correct canonical project, retaining exact session,
parent, directory, route, busy/idle and attempt identities. Reject genuinely
foreign sessions and honor moves/archive/delete, out-of-order hints, stale
reads, transient native errors, cancellation and final resource release.
Preserve bounded cursor/queue reads and idle-no-work behavior.

Repair the shared captured-provider cause for host-session and transcript-meta
folds together. Live source/client and event capability membership must follow
lease acquisition/release without preserving a disposed context. Keep one
writer for each existing fold, stop it only after its final lease, and retain
queued work/cursors across a provider handover. Audit any other sibling only
for this same cause, not unrelated enrichment or another inventory/timer.

Radar must consume restored rows and actual current model/tool events. During
incomplete or failed delivery it must not turn missing facts into a confident
“No session has called a model or a tool” assertion. Use existing assignment/
session/stream facts for an honest missing/unknown state, never fabricate a
busy session or duplicate native inventory in the GUI. A UI wording change alone
does not satisfy this repair.

### Verification

Add a discriminating native-adapter/core/fold regression with:

- The supplied two-generation reproduction, promoted from the driver's scratch
  script into permanent tests: same fold identity, first creator released,
  second provider live, then actual rows recovered.
- Both host-session and transcript-meta source/client **and event** handover:
  sessions/messages created after the old lease releases, detach/reattach,
  attach resync and final-release cleanup. No duplicate writers, leaked retired
  context/event memberships, cursor reset or new polling.
- Managed sessions in two actual native/Git worktree roots and a canonical
  unmanaged helper, including sessions created after initial seed completion.
- Hints/resync/queue retry after the stale provider loses capabilities; exact
  stored rows, parent/attempt/route/busy facts and downstream Radar frames appear
  from the live provider without another inventory or polling.
- Reordered events, transient unavailability, detach/reattach and final release;
  foreign/moved/archived sessions remain correctly filtered, idle reads stop.
- Registered stored streams → `assembleLive` → Monitor/Flow with real model/tool
  timestamps: visible workers/activity rather than false empty-state claims.
  Incomplete delivery stays explicitly unknown, not invented activity.

Run `bun run verify`; focused new lifetime/delivery tests; existing
`bun test src/core/ src/host-sessions/ src/transcript-meta/
src/streams/sources/host-sessions.test.ts src/streams/sources/radar.test.ts
src/streams/sources/radar-flow.test.ts src/radar/`; and both server/GUI builds.
No tests against writable production SQLite or user settings.

Architect reviews and integrates the repair. Coordinate the driver's regular
build/reload, without a new profile or restarting/discarding model workers.
Verify the exact still-running sessions (or explicitly identified successors if
they finish naturally) against native activity, materialized rows and actual
Monitor/Flow activity. Record actual host/version/commit/timestamps and any
remaining coverage gap. Do not claim live acceptance from fake-host tests alone.

## Coordination

This repair is independent of LZ-289/LZ-297 implementation and needs no Settings,
PR-home or hierarchical-capacity prerequisite. Keep their scopes/attempts and
the retrospective intact. LZ-286's known unplanned-task Architect-routing repair
still waits for its real shared-file reservation; Radar must not change that
task or its integration authority.
