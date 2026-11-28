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
- Keep one native-event membership within the new provider pool and move it when the selected
  provider changes. Every new membership's attach callback resynchronizes by the existing host
  cursor. During deployed legacy→fixed overlap, a legacy closure can retain its old membership;
  this change does not claim to retire that closure.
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

## Architect review and integration

Accepted snapshot `53aaf85d8909205ada1596756a28448cd0e55121` was merged into
`main` as `0335dce6a0df278bc7142f0a586c7441d7f4016a`. Source, tests, scripts
and dependency manifests match the accepted snapshot exactly; intervening main
changes were documentation only. Runtime task and combined checks passed:
quality, public-session delivery, fold/Radar regressions, and server/GUI builds.
No redundant broader check was run for the documentation-only composition.

Independent review found no source-level blocker for default old→fixed delivery.
The regular-service diagnostic at `2026-11-28T22:33:39.869Z`, PID 2924,
reported all four event-type hubs in `every-copy` mode. The driver's isolated
default fixture restores rows and delivers subsequent replacement events.
The isolated opt-in `LAZERS_NATIVE_EVENT_PAIR=1` case still demonstrates a
legacy-membership event-delivery failure; it is not an observed cause of the
current default-service missing rows. Event-mode deletion remains on hold
pending root's host/API performance and semantics research.

The worker's earlier missing `delegated_agent_admissions` table failure was also
seen once by the reviewer: focused core tests returned 4 pass / 1 fail, with an
asynchronous capacity-initialization stack. The unchanged parent returned 5/0;
the candidate's isolated test, preceding-test prefixes and second full core run
passed, as did runtime task/combined checks. The cause is **intermittent and
unconfirmed**, not a proven inherited fixture defect or a reproducible blocker.
This evidence does not erase the failed runs.

Regular Desktop activation and exact current-worker/materialized-row/Flow
observation remain root-owned and unperformed at integration. Preserve that
distinction when filling the live-observation table above.
