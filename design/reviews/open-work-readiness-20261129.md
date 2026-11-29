# Open work and running build, 2026-11-29

Snapshot: native API/read-only `tasks.sqlite` at Unix milliseconds `1795981968118`,
followed by regular Desktop checks. Validated source: main `8e99a08cc`.

## Unresolved failures and review

| Item                                   | Source/observation                                                                                                          | Remaining action                                                                              |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Passing checks generate output forever | `VerificationCandidate.captureAutomaticFixes` still recaptures changed work. `8a10abe90` fixes the failing-check loop only. | Resolve nonconvergence without omitting authored source or accepting unchecked changes.       |
| Existing check effects at upgrade      | `candidateUndecided` matches new `messageID`; older effects retain previous behavior.                                       | Exercise an upgrade with checks in progress.                                                  |
| Crash/takeover coverage                | `captureFailedWorkspace` preserves later edits.                                                                             | Test takeover resubmission with build output and a crash between Git update and DB recording. |
| Scope-key upgrade (M3)                 | `CommandsScope.intendScopeInstructions` writes `lazers-scope-<attempt>`; native adapter only upserts that exact key.        | Reconcile older suffixed keys for surviving workers.                                          |
| Disposed follower Start                | `runtime-start-routes.test.ts` still fails its disposed-follower case; three-way review traces the post-close store read.   | Correct disposal behavior, retain regression.                                                 |

The other baseline runner failures are bounded native fallback in `cleanup-convergence.test.ts`
and reviewed merge cleanup in `runtime-combined.test.ts`. They need assertion/product triage;
this audit does not establish that both are production defects.

Memory: public session storage avoids the reproduced host observer leak, but a new
post-activation heap series, service retained-object attribution and GPU measurements remain.
Host `createRequestQueue()` synchronous-throw slot cleanup and host session-store contributions
remain uninstalled. See [memory findings](renderer-memory-20261129.md).
`TASK_SOURCES.currentActivity` still subscribes to `runner_attempts`; M6 needs measured
invalidation/render cost, not an assumption that each invalidation renders.

## Unfinished runtime plans

| Plan/task                              | Stored state                                               | Work remaining                                                                                                                                                                  |
| -------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Settings producers `ba47071d…`, LZ-293 | Running takeover `d1c342f5…`, original workspace preserved | Candidate `3993eb2b` includes latest main. Architect reports 67 focused tests, verification and builds passing. Finish native inheritance/update/clear, review and integration. |
| Same plan, LZ-294                      | Queued; no attempt                                         | Native custom scheduled workers, after LZ-293 integration.                                                                                                                      |
| Required review `f7d01fc6…`, LZ-305    | Queued; no attempt; priority 1                             | Required native Auditor integration-review lifecycle. LZ-304 is already task-integrated; current blocker is LZ-293 write overlap.                                               |
| External UI `6f0d7c60…`, LZ-295        | Draft/unadmitted; no attempt                               | Reserved external Opus Settings/Agents/concurrency UI. No completed external candidate is recorded by this reservation.                                                         |

LZ-306 is integrated, including its runtime integration record. LZ-292 and LZ-304 are
accepted nodes in unfinished multi-task plans, not pending fresh implementations.
Global and project dispatch are enabled. Three plans remain unfinished.

## Planned but not completed

- `settings-agents-20261128.md`: pending LZ-293/294/295 above.
- `release-0.3.0-20261129.md`: LZ-305 and Settings, then assembled regular Desktop Changes/PR/trunk/Settings/capacity walkthroughs and final clean installed-package/upgrade qualification. Earlier tarballs exclude pending features.
- `design/gambits.md` explicitly says proposed implementation. No Gambit runtime symbols were found in `src/`. Inventory/preseed, ranked guidance delivery, outcome scoring and retirement remain proposed. AFT-inspired ranked local search is also proposed in `context-search-and-memory-20261128.md`; existing Repomix context is not that feature.
- Trajectory proposals for compact repeated task/map delivery and initial keyed scope delivery remain unimplemented by the four corrections.

## Native work and activation

The active-session sample contained the Sol High Architect, two Sol High General helpers,
one fixture Architect and two Luna Max fixture Implementors. The latter exercise owned
LZ-293 fixtures A/B; they are not LZ-294 or LZ-305 workers. Activity changed during the sample.

Loaded plugin source is this checkout. `dist/server.js` initially lacked
`candidateUndecided` despite main containing it. Rebuilt GUI/server after verification,
checked that the bundle includes the correction, and reloaded the regular service at
`1795981944005` in 702 ms. All five IDs active immediately before reload remained active
immediately afterward. No Desktop window reload or isolated instance was used.

Post-reload plugin status: active. Registered reads: Tasks 20 rows/6 ms; Trajectory
events 10/9 ms and attempts 4/3 ms; Models assignments 10/2 ms; Changes history 4/3 ms.
Desktop Tasks showed four open tasks with concrete LZ-293 blockers. Radar showed 37 flows
over two minutes. Radar also retained a location-shutdown cancellation label while Tasks
showed Architect active; this status presentation needs review. Subsequent Architect tool
activity continued; the label alone does not establish a current scheduler stall.

These observations establish latest-build activation and working reads/panels. They do
not establish completed feature walkthroughs, a leak-free process or release readiness.
