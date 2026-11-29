# Delegated capacity Settings consumer contract

LZ-299 extends the existing `lazers_settings` authority and shared task database. Settings are not
an admission cache: the scheduler rereads them inside the same SQLite write transaction that
reserves a slot. The GUI consumes these registered boundaries and must preserve the selected
server, project key, and physical root key while a read or write is pending.

## Registered boundaries

| Purpose                                | Registered API                                                                                       |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Read global/project settings           | Streams `projects.global` and `projects.list` (`settings` JSON)                                      |
| Read capacity settings and usage       | Permission-checked stream `projects.capacity`; RPC `lz.projects.capacityStatus` for a specific scope |
| Write global/project capacity settings | Permission-checked RPC `lz.projects.setCapacitySetting`                                              |
| Set/clear a root override              | Permission-checked RPCs `lz.projects.setRootCapacity` and `lz.projects.clearRootCapacity`            |

The stream source is `projects.capacity` (`PROJECTS_SOURCES.capacity`, `projectsRefs.capacity`,
`projectsCapacitySource`). Its filter requires a live `sessionID` and accepts optional
`scopeKind`, `projectKey`, and `rootKey`; its authorizer checks
`lz-project-capacity-read` against the selected global, project, or physical-root resources rather
than inheriting the serving checkout's permission target. It is keyed by `scope_id`, ordered by
scope kind, project key, root key, and id. Its rows report
`configured_limit`, `configured_source`, `inherited_from`, `active`, `queued`,
`effective_limit`, `remaining`, `limiting_scope`, `over_limit`, and `blocked`. Global,
project, and saved plan-home roots are represented; root rows also appear after an override or
admission has established the root identity. `capacityStatus` can read a root before its first
admission.

The existing Projects list/global streams and `setSetting` retain their current interface for
other Settings controls. Capacity consumers use the permission-checked capacity RPCs: every request
includes `sessionID`, which must be live in the serving OpenCode project. The server checks
`lz-project-capacity-read` or `lz-project-capacity-write` against the selected scope's resource
paths; denied permissions are host RPC failures, not `ProjectsOutcome` refusals. A write does not
accept model-supplied project identity in place of the selected registered project key. A root
write additionally requires an absolute root path. The path is canonicalized to the physical
worktree identity before storage.

## Scope, precedence, and values

```text
global.globalSlots
  └─ project.limit
       └─ root override, else global.rootSlots
```

- `globalSlots` limits all scheduler-dispatched workers and owned helpers in the task database.
- Project `limit` covers all execution roots for that registered project.
- `rootSlots` is the inherited root default. A root is the physical plan home from its saved
  workspace binding; a legacy plan uses its canonical project checkout. Ephemeral worker
  worktrees, task IDs, PRs, and origin revisions do not define root identity.
- `setCapacitySetting` accepts `{ sessionID, scope, name, value }`, where global `name` is
  `globalSlots` or `rootSlots`, project `name` is `limit`, and `value` is a positive integer or
  `null` to clear the stored setting to its built-in default. Its output is `ProjectsOutcome`:
  `{ ok: true }` or `{ ok: false, refusal, message }`.
- `setRootCapacity` accepts `{ sessionID, projectKey, rootKey, limit }`, with a positive integer or
  explicit `null`. `null` means this root adds no root ceiling; global and project ceilings still
  apply. `clearRootCapacity` accepts `{ sessionID, projectKey, rootKey }` and deletes the override,
  restoring inheritance from the _current_ `rootSlots` value. Both outputs are `ProjectsOutcome`.
- Global/project settings keep their existing semantics: `null` through `setSetting` clears the
  stored value and resolves to the built-in default (`null`, no ceiling); clearing never snapshots
  another scope's effective value.
- `configured_source` is `stored` or `built-in` for global/project values, and `root-override`,
  `root-default`, or `built-in` for a root. `inherited_from` is `global.rootSlots` when a root has
  no valid explicit override.

`effective_limit` is the tightest configured ceiling for the selected scope. `remaining` is the
nonnegative minimum of each applicable ceiling minus its active count, so a root's status reflects
work in other roots and projects. `limiting_scope` names the currently full or tightest applicable
scope. `over_limit` indicates admitted work is finishing above a lowered ceiling; admitted work is
not preempted. `active` counts admitted native executions and runner attempts in `preparing` or
`running`; `queued` counts durable queued requests. `blocked` is the queued count when the
effective remaining capacity is zero.

## Admission, queueing, and refresh

All relevant limits are checked and reserved atomically in `delegated_agent_admissions`. A queued
request is eligible only when global, project, and (when present) root capacity are all available.
Selection scans the shared priority order for the first eligible request, so a full project/root
cannot hide eligible work elsewhere. Direct Architect delegation and planning/research/review
children stay outside this scheduler accounting. Helpers started by admitted scheduler workers
inherit that worker's proved root; project-wide scheduler work has no invented root.

Writes, admissions, releases, and runner-state changes invalidate `projects.capacity` through the
shared database table-revision feed. In-process project schedulers are woken together. Admission
waiters use the same event feed with a one-second fallback for writes from another process. A
stream client should renew its lease and apply the stream revision before treating a read as
current; reconnect by reopening the same source and scope filter.

## Validation and errors

- `setSetting` accepts only declared global/project setting names and their Zod-validated values.
  Its existing `null` behavior clears the stored value. Invalid values return
  `{ ok: false, refusal: "SETTING_INVALID", message }`; missing project keys return
  `PROJECT_MISSING`.
- `setRootCapacity` accepts `limit: null` or a positive integer. `clearRootCapacity` requires a
  registered project and a nonempty absolute root key. Invalid roots/limits use
  `SETTING_INVALID`; a missing project uses `PROJECT_MISSING`.
- `capacityStatus` accepts `{ sessionID, scope }`, where scope is `{ kind: "global" }`,
  `{ kind: "project", projectKey }`, or `{ kind: "root", projectKey, rootKey }`. It returns
  `{ ok: true, status }` or the same typed refusal shape for a missing project or invalid root.
  SQLite contention or an unavailable host registration remains an RPC/stream failure; callers
  should retain their draft and retry without assuming the write committed.
- Root clearing is a distinct operation from writing explicit `null`; the latter is an explicit
  no-root-ceiling override.
- Stream frames use the shared `lazers.streams` contract: `open` returns `{ seq, data, anchor }`,
  later writes arrive as `changed { stream, seq }`, and `read` returns the current frame. Reopen
  the same source/filter after a lost stream and reapply the new frame; there is no per-scope
  revision field or replayed event log.
