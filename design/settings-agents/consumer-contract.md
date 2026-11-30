# Settings consumer contracts

These are the implemented producer contracts for the reserved Settings consumer. Both read the
shared task database through registered `lazers.streams` sources declared in
[`src/streams/sources/projects-ref.ts`](../../src/streams/sources/projects-ref.ts) and registered by
[`src/streams/sources/index.ts`](../../src/streams/sources/index.ts):

| Contract                                        | Source              | Ref                     | Session check                                   |
| ----------------------------------------------- | ------------------- | ----------------------- | ----------------------------------------------- |
| [Project setup summary](#project-setup-summary) | `projects.setup`    | `projectsRefs.setup`    | None, like the other Projects list sources      |
| [Delegated capacity](#delegated-capacity)       | `projects.capacity` | `projectsRefs.capacity` | Live `sessionID` and `lz-project-capacity-read` |

## Project setup summary

The setup summary is a selected-project stream, separate from profile editing and the detailed
verification streams.

### Exported type and stream

`ProjectSetupSummarySchema`, `ProjectSetupSummary`, and `ProjectSetupProofCounts` are exported from
[`src/projects/contract.ts`](../../src/projects/contract.ts). The row returned by the actual stream
has this shape:

```ts
type ProjectSetupSummary = {
  key: string
  code: string
  name: string
  checkouts: string[]
  state: "no-profile" | "active" | "invalid-unreadable"
  revision: number | null
  proofDate: number | null
  proofCounts: {
    total: number
    proven: number
    failed: number
    notRun: number
  }
}
```

Use `projectsRefs.setup` from
[`src/streams/sources/projects-ref.ts`](../../src/streams/sources/projects-ref.ts), with source
name `projects.setup`, filter `{ key: selectedProject.key }`, order `"key"`, and window `1`. Its
public columns are `key`, `code`, `name`, `checkouts`, `state`, `revision`, `proofDate`, and
`proofCounts`. `key` is the stable registered project key; `checkouts` identifies its registered
paths. The source returns zero rows for an unregistered key, not a fabricated no-profile row.

`state` reports the active profile document's readability, not command health. `proofCounts` and
`proofDate` describe only the stored proof set for the active revision (or the unreadable active
row); the date is the latest `ranAt` in epoch milliseconds. A failed proof remains historical
warning evidence while `state` is `"active"`. It does not report current task-verification health.
No active revision returns `"no-profile"`, a null revision/date, and zero counts. A malformed or
schema-invalid active payload returns `"invalid-unreadable"` and preserves its revision and proof
evidence.

Positive selected-project call, exercised through the registered `lazers.streams` handler and a real
reader pool in [`test/projects-settings/setup-summary.test.ts`](../../test/projects-settings/setup-summary.test.ts):

```ts
const setup = createStream(transport, projectsRefs.setup, () => ({
  filter: { key: selectedProject.key },
  order: "key",
  window: 1,
}))
```

The returned frame has one compact row for a registered project. It contains no profile payload,
proof output tails, or revision history.

### Errors and on-demand detail

A successful row with `state: "no-profile"` is different from a stream failure. A missing/unreadable
transport or source yields the registered `lazers.streams` error `stream_failed`; an unknown stream ID
on later operations yields `unknown_stream`. The GUI `createStream` keeps transport failures in
`GuiStream.error()` and `loaded()` state. Do not convert either failure or a zero-row response into
`"no-profile"`.

The compact summary does not replace detail reads:

- `projectsRefs.revisions`, source `projects.revisions`, filter `{ key, state: "active" }`, window
  `1` returns the full active profile document and map preview.
- `projectsRefs.proofs`, source `projects.proofs`, filter `{ revisionID }` returns commands,
  outcomes, timestamps, reasons and output tails.
- Superseded revision metadata remains available from `projects.revisions` with state
  `"superseded"`.

`Projects.saveProfile` still proves and activates immediately. Setup remains optional, no-profile
execution is unchanged, and failed fix/install commands remain ineligible for unattended use.

## Delegated capacity

LZ-299 extends the existing `lazers_settings` authority and shared task database. Settings are not
an admission cache: the scheduler rereads them inside the same SQLite write transaction that
reserves a slot. The GUI consumes these registered boundaries and must preserve the selected
server, project key, and physical root key while a read or write is pending.

### Registered boundaries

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

### Scope, precedence, and values

```text
global.globalSlots
  └─ project.limit
       └─ root override, else global.rootSlots
```

- `globalSlots` limits all scheduler-dispatched workers and counted native helpers in the task database.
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

### Admission, queueing, and refresh

All relevant limits are checked and reserved atomically in `delegated_agent_admissions`. A queued
request is eligible only when global, project, and (when present) root capacity are all available.
It is admitted unless an earlier eligible request in the shared priority order competes for one of
its limited scopes: any earlier eligible request when `globalSlots` is set, one in the same project
when the project `limit` is set, or one on the same root when that root has a ceiling. Another
project's request competes only while that project has a loaded core (`project_presence`) that can
dispatch it; an unloaded project's head keeps its place without blocking loaded projects. A full
project/root therefore cannot hide eligible work elsewhere, priority holds among requests that share
a ceiling, and with every applicable ceiling unset a request is admitted at once, as before capacity
existed. Direct Architect delegation and planning/research/review children stay outside this
scheduler accounting. Scheduled Implementor and Auditor workers cannot delegate (native `subagent`
is denied). A counted helper started by another counted helper inherits that helper's root; other
counted helpers count only against global and project scopes, with no invented root. A native admission whose owning process
has exited before its child session was bound is released on the next admission pass; a bound child
keeps its slot until its session is observed to finish.

Writes, admissions, releases, and runner-state changes invalidate `projects.capacity` through the
shared database table-revision feed. In-process project schedulers are woken when admission states,
active attempts, or a capacity ceiling change; a pass that rewrites unchanged rows wakes nothing.
Admission waiters use the same event feed with a one-second fallback for writes from another
process. A stream client should renew its lease and apply the stream revision before treating a read
as current; reconnect by reopening the same source and scope filter.

### Validation and errors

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

## Project agent-instruction supplements

The canonical project's `lazers_settings` rows are the sole durable authority. A supplement is
keyed by registered project key and native agent ID; it is not written into OpenCode's agent
configuration and does not change packaged instructions or the native agent definition.

### Registered RPC contract

Both methods are on `lz.projects` and require a live `sessionID` from this OpenCode project, the
selected registered project `key`, and an `agentID`:

```ts
agentInstructions({
  sessionID: string,
  key: string,
  agentID: string,
})
// -> { ok: true, view: ProjectAgentInstructionView }
//  | { ok: false, refusal, message }

setAgentInstructions({
  sessionID: string,
  key: string,
  agentID: string,
  expectedRevision: number,
  instructions: string | null,
})
// -> { ok: true, view: ProjectAgentInstructionView }
//  | { ok: false, refusal, message, current?: ProjectAgentInstructionView }
```

`agentInstructions` checks `lz-project-agent-instructions-read`; writes check
`lz-project-agent-instructions-write`. Both checks target the registered checkouts of the selected
project. The caller must be in that project's native location, and missing agents return
`AGENT_NOT_FOUND`. A denied permission or foreign session is an RPC failure, not a refusal payload.

`ProjectAgentInstructionView` is exported from `src/projects/contract.ts`:

```ts
{
  projectKey: string
  agentID: string
  revision: number
  packagedBase: string | null
  nativeSystem: string | null
  nativeProvenance: {
    kind: "none" | "agent-registry"
    description: string
  }
  supplement: string | null
  effectiveInstructions: string
}
```

`nativeSystem` is the effective text returned by the native agent registry. OpenCode does not expose
the source file or config layer for that text. The view omits request headers, request body,
permissions, model settings, and other agent configuration. `effectiveInstructions` joins the
packaged base, native system text, and saved supplement without writing the joined result back to
OpenCode.

OpenCode 2.4.2 applies configured agent `system` text after package transforms. The native registry
may therefore contain only that configured text. LAZERS also ensures the packaged role base once
at the outgoing `context`, `generate`, and `compaction` request boundaries. Existing native system
parts, instruction provenance/cache metadata, tools, options, and routes are not rewritten.
The composition guarantee concerns the actual model input, not a wrapper in every registry read.

### Revision and prompt semantics

- `expectedRevision` is a per-project, per-agent compare-and-set value. A stale write returns
  `REVISION_CONFLICT` and includes the current view; it does not overwrite the current row.
- Empty or whitespace-only text clears the supplement. A changed save or clear advances revision;
  an unchanged save keeps it. Agent IDs follow the native registry; no additional ID or supplement
  size cap is imposed here.
- Before each prompt, the plugin reads the session's canonical project key and agent ID, then
  replaces one stable keyed session instruction entry. A worker in a runtime-managed worktree uses
  its canonical project's settings, not the worktree path. A changed supplement is visible on the
  next prompt; clearing removes only this keyed entry.
- The entry is refreshed at prompt admission, so an OpenCode reload does not append duplicate
  copies or freeze an older supplement in the worker's session. Native system text and the
  `lazers:packaged-agent:<id>` section remain separate and are preserved.
- OpenCode preserves a compacted instruction baseline until its next epoch. Request composition
  therefore also reads canonical settings at `context`, `generate`, and `compaction`, removes
  only the provenance-identified `api/lazers-project-agent-supplement` baseline source, and adds
  one current request-local supplement (or none after clear). Other source text, native metadata
  and cache hints remain intact. Native chronological update/removal messages remain history;
  they are not additional active keyed entries and are not erased or rewritten. Evidence counts
  distinguish the current system prefix from those historical messages.
- Another project or agent has an independent revision and value. A project key from another
  location cannot be read or written through the current location's RPC.
- Delivery errors are reported without failing prompt admission. Managed workers retain the
  existing uncapped execution policy; native request settings and routes remain preserved.

## Native worker catalog, mapping, and trajectory

The scheduler uses OpenCode's native agent registry for the definition and exact ID. It does not
mirror custom definitions into LAZERS storage.

### Catalog and selection

`PlanInput` in [`src/runner/schema.ts`](../../src/runner/schema.ts) accepts an optional
`workerAgent` string (1–200 characters). Omission alone defaults to `lazers-implementor`. An
explicit ID is never substituted: the canonical native definition must exist, be enabled, and use
`subagent` or `all` mode. Primary-only, missing, disabled, or unavailable custom definitions fail
dispatch before an attempt starts.

Before each managed custom-worker prompt, the runtime reads the current canonical native definition
and checks it against the assigned location. If they differ in an owned isolated worktree, LAZERS
uses that location's scoped live `agent.transform` after native configuration. It replaces only the
selected registry entry, reads back mode, system, instructions, request settings, step limit, and
permissions, and keeps the exact session and admitted route. The next managed prompt refreshes
an already-loaded worktree without reloading it or editing native config files.
The registration is scoped to the location; unrelated agents and checkouts are untouched.
OpenCode has no per-session registry overlay: a different live session using that same ID in the
owned location, a missing setup capability, or failed readback holds before prompting. LAZERS
does not make this registry change in a shared or foreign checkout.

The registered Code Mode tool is `lz-worker-catalog`
([`registerWorkerTools`](../../src/runner/tools.ts)); its read implementation is
[`nativeWorkerOptions`](../../src/runner/catalog.ts). Input `{ agentID?: string }` reads that exact
agent at the caller's native location; omission reads `lazers-implementor`. Its `configuredAgent`
contains `{ agentID, route }`, while `options` are the live model catalog. The tool is advisory:
catalog metadata does not validate, rewrite, or change a selected route and it does not start model
inference.

### Mapping producer and route resolution

The existing versioned `model_mappings` store accepts worker personas and exact native agent IDs
through `ModelMappingSubject` in
[`src/models/agent-ids.ts`](../../src/models/agent-ids.ts), and the input/record/resolution schemas
in [`src/models/mapping-schema.ts`](../../src/models/mapping-schema.ts). A route keeps its exact
provider, model, and optional variant. Agent routes are shared or project scoped; only personas
have a task layer.

The registered tools are `lz-configure-models` and `lz-get-model-settings`, installed by
[`registerModelTools`](../../src/models/tools.ts). Configure accepts the exact native ID in
`persona`, writes into the existing shared/project mapping layers, and returns the saved mapping.
Pass `subjectKind: "native-agent"` to distinguish an agent named `ui`, `systems`, or
`small-refactoring` from a worker persona. Omitted `subjectKind` retains the historical
interpretation, and existing revisions keep their identity. Both keys can coexist in the same layer.
Get accepts `{ taskID?: string, agentID?: string }`; supplying `agentID` includes that exact
subject beside the historical persona and built-in entries, with the same revision, layers,
resolution and provenance. A requested custom subject includes `subjectKind: "native-agent"`;
read rows by both fields when an ID collides. `ModelMappingResolver.resolve({ persona })` and
`ModelMappingStore.agentRoute(agentID)` are the code consumers for dispatch and native agent
transforms. Unknown IDs receive their literal ID as the stable display label; inherited object
property names such as `constructor` are ordinary IDs, not labels.

For a new managed dispatch, route precedence is explicit plan `workerModel`, then the selected
persona's task/project/shared mapping, then the selected native agent's current route. The route
read is repeated at dispatch; the attempt freezes the actual agent and route. Running attempts
keep those recorded values.

### Trajectory facts and navigation

The registered `trajectory.attempts` source is
[`trajectoryAttemptsSource`](../../src/streams/sources/trajectory.ts). Its public source name,
filter and columns are in [`trajectory-ref.ts`](../../src/streams/sources/trajectory-ref.ts):
`TRAJECTORY_SOURCES.attempts` and `trajectoryAttemptColumns`. The `agent_id` column is the exact
native ID from `runner_attempts.policy.agent`; `model` is the route from the same frozen policy.
The source is registered through [`src/streams/sources/index.ts`](../../src/streams/sources/index.ts).
`lz-inspect-trajectory` uses [`inspectTrajectory`](../../src/trajectory/read.ts); each attempt
summary exposes `agentID` and its admitted model from that policy. Historical built-in attempts
remain readable, and no observed session identity is substituted for the recorded attempt fact.
