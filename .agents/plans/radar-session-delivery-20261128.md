# Restore live Radar session delivery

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
- This supports a concrete reload/overlapping-generation reproduction:
  a shared fold may retain an old core's source after that core loses its last
  provider, even though another core/location is live. Reproduce and verify
  before choosing the repair; do not assume project-ID mismatch or patch
  native rows by hand.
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

Audit sibling host-backed fold consumers only for the same captured-provider
lifetime cause; group a necessary shared fix rather than adding symptom-specific
inventories or timers.

Radar must consume restored rows and actual current model/tool events. During
incomplete or failed delivery it must not turn missing facts into a confident
“No session has called a model or a tool” assertion. Use existing assignment/
session/stream facts for an honest missing/unknown state, never fabricate a
busy session or duplicate native inventory in the GUI. A UI wording change alone
does not satisfy this repair.

### Verification

Add a discriminating native-adapter/core/fold regression with:

- Two overlapping generations/locations for one project sharing the fold;
  release the first creator's provider while the second stays live.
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
