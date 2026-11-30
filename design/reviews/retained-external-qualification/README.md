# External retained qualification (LZ-294)

`lz-plan-command` → `verify-retained` now has one optional field:
`externalPredecessor`, the exact artifact of the latest **failed** attempt.
`artifact` remains the exact candidate to check. This explicitly selects an external
descendant; omitting it preserves the recorded-result / authorized same-worker-repair
behavior.

```text
running plan + effective dispatch pause
  ready node + latest failed attempt's recorded predecessor
    strict descendant + current effective edit/create/protected scope
      existing isolated retained checks → RETAINED_ACCEPT (node only)
        ordinary combined verification → plan acceptance
```

The original attempt remains failed, with its original artifact, input, session,
policy, route, usage, effects and receipts. Neither the source worktree nor the home
must have the candidate at HEAD or be clean. Neither is adopted, reset, checked,
prompted or cleaned by this call. No external source-worktree path is needed:
the exact commit must be available in the original repository's shared object store.

The existing retained record carries the predecessor, candidate's baseline-relative
changed paths/statuses, and effective pause. Preparation proves strict ancestry and
scope; reservation, check advancement and publication recheck live task/plan
revisions, latest attempt, cancellation/disposition, pause, scope and competing
execution/adoption/retained authority. Scope is reevaluated through `classifyChanges`,
including exact protected-path releases. A changed plan version alone is not a
revocation. No new table, machine, scheduler, resource owner or continuation exists.

The existing native-worktree, profile pin, isolated resource, receipt recovery and
non-forced cleanup paths are unchanged. A failed or mutating verifier does not
accept the candidate; its receipt and any dirty verification checkout remain.
Replay the exact request ID/input after a lost response; a new request after failure
gets fresh checks. Acceptance of the task is not integration or source-cleanup
authority.

## LZ-294 call after Architect integration/activation

Read `lz-inspect-plan` first. The read-only observation during this implementation
was plan revision **2**, version **33**, running, dispatch-paused, with LZ-294 ready
and latest attempt `98771e49-85ec-48f2-b3b9-71ba3ff1f491` failed. The task revision
was **1**. Do not unpause or resume/retry the worker. If those bindings changed,
inspect the new facts rather than substituting a new attempt or candidate.

```js
await tools["lz-plan-command"]({
  requestID: "lz294-reviewed-external-3b37505a-retained-v1",
  planID: "ba47071d-a69e-4cc0-890d-122e76bb7a9c",
  action: "verify-retained",
  projectID: "b5da4cadd97e51f2f6c88ff71daa1006f6a5b7df",
  planRevision: 2,
  taskID: "c2823883-420c-4698-8a56-4131036e76de",
  taskRevision: 1,
  attemptID: "98771e49-85ec-48f2-b3b9-71ba3ff1f491",
  externalPredecessor: "c8889fb3057c7167360da4418e25b4acbad24d08",
  artifact: "3b37505a28bc587ae150e4c07aa913636bb3d17f",
  reason:
    "Qualify the reviewed strict descendant containing the original LZ-294 implementation plus only four event labels, under the exact event-names.ts protected-path release; preserve the failed attempt and dispatch pause.",
})
```

This call was **not executed** during implementation. The supplied external
mapping/trajectory 99-pass/1-fail before and 100-pass/0-fail after review is not a
runtime acceptance receipt. The registered call must produce its own checks;
the ordinary combined check must still accept the plan, and integration remains
Architect-owned.

## Decision log

| Source finding                                                                                                                                                      | Common cause                                                                                        | Repair / tradeoff                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Preparation rejected running plans and all changed artifacts except authorized same-worker repairs; command reservation and publication repeated those assumptions. | Retained verification conflated immutable candidate provenance with a resumed worker's source HEAD. | Explicit predecessor selects a bounded external lineage inside the same operation. Ordinary callers retain their old rules. |
| A paused auto-repair node is ready while its original attempt is failed.                                                                                            | Dispatch pause is not a plan hold.                                                                  | Reuse ready → accepted `RETAINED_ACCEPT`; preserve the effective pause and failed attempt.                                  |
| Scope amendments can release one exact protected file.                                                                                                              | A protected subtree is not a blanket prohibition after a normal exact release.                      | Check the current effective scope at admission and publication, never rewrite the task specification.                       |
| The retained test fixture lacked the integration-review installation extension required by current runtime ticks.                                                   | Fixture bootstrap lagged the existing installation boundary.                                        | Install the existing extension before constructing the runtime; no production schema changes.                               |

Regression coverage lives with the registered-command fixture in
`src/runner/retained-reverify.test.ts` and exercises real Git commits and check
subprocesses through the normal preparation/execution path. The fixture host
implements the existing native-worktree seam; it does not establish new native host
semantics.
