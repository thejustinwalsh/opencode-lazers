# Radar session delivery repair

## Root cause

The host-session and transcript-meta folds are leased once per database and canonical project, but
their native source/client and event callback were captured by the generation that created each
fold. Core capabilities are registered per code generation/location and are removed when that
location releases its core. A shared fold could therefore keep an unusable source after its creator
left, while another location was still live.

## Repair

- Keep one fold, queue, projection writer and cursor set per database/project.
- Route each fold read through the newest live provider; remove its context and event references on
  release, then fall back to the next live provider.
- Keep exactly one native-event membership per fold and move it when the selected provider changes.
  Every new membership's attach callback resynchronizes by the existing host cursor.
- On provider change, reopen only backed-off queue entries in bounded pages. Failed recovery entries
  retain the existing retry timer and backoff.
- Carry stored-session, transcript, stream-loading and stream-failure coverage into the Radar model.
  Flow reports incomplete coverage rather than presenting missing activity as proof of inactivity.

## Evidence and remaining observation

`test/radar-host-sessions/provider-lifetime.test.ts` exercises overlapping host providers, creator
release, recovery of a parked native read, two worktree directories, an unmanaged child, the
transcript client's failover, native event delivery and stored-stream-to-Flow activity.
`src/radar/flow-model.test.ts` and `src/radar/live-view.test.ts` cover missing, unread and failed
activity coverage without fabricated sessions.

The regular Desktop/native comparison is not yet observed by this implementation worker. It remains
Architect/driver-owned after integration; no live acceptance is claimed here.

| Live observation field              | Status                                              |
| ----------------------------------- | --------------------------------------------------- |
| Host and OpenCode version           | Pending Architect/driver observation                |
| Integrated commit                   | Pending integration                                 |
| Observation timestamps              | Pending Architect/driver observation                |
| Exact running sessions / successors | Pending Architect/driver observation                |
| Remaining live coverage gap         | Not measured; fake-host tests are not live evidence |
