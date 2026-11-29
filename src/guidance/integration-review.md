# Architect integration review

Before recording task, plan, batch, managed-target or legacy-trunk integration, stage the exact
accepted candidate with `lz-integration-review` (`action: "stage"`). For a plan, omit `taskID`; for
a task or batch, provide the primary `taskID` and, for a batch, the complete `taskIDs` set. Supply
the exact artifact, target branch, current target HEAD and a reason. If more than one accepted
attempt matches a task, supply its explicit `attemptIDs`.

Selecting or reconciling an integration target only records target authority. It is not a review
and cannot release prerequisites or cleanup.

Start and inspect the registered Auditor through the same control:

```ts
lz - integration - review({ requestID: "review-start-1", action: "start", reviewID })
lz - integration - review({ requestID: "review-inspect-1", action: "inspect", reviewID })
```

The report must describe the staged candidate and participants, findings, appended fixes, selected
and omitted/uncertain task and combined checks, exact check results, final commit and remaining
concerns. `repair-needed`, failed checks, open findings or uncertain coverage are not approval.
Give the Auditor concrete repair or rerun direction and call `resume` once per deliberate round;
the native session, candidate, earlier reports and commits remain available. If a session is gone,
resume seeds a replacement with the retained report. Do not create duplicate reviews or treat an
idle/partial session as a report.

Architect alone decides whether the reviewed result is acceptable. `finalize` requires a complete
report and proves that its final commit is on the selected target. If that unchanged reviewed range
is still present after unrelated target movement, `reconcile` records the Architect's reason and
new target HEAD. A changed candidate, participant set or target identity needs a newly staged
review.

Only after finalization, record the actual landing through `lz-plan-command` with `action:
"integrated"` and the exact task, batch or plan fields. The integration receipt then binds the
Auditor final commit; it does not rewrite the original task artifact or attempt history.

```ts
lz -
  integration -
  review({
    requestID: "review-finalize-1",
    action: "finalize",
    reviewID,
    expectedTargetHead: "<current target HEAD>",
    reason: "The complete report and selected behavior checks cover this candidate.",
  })

lz -
  plan -
  command({
    requestID: "record-landing-1",
    planID,
    action: "integrated",
    taskID, // omit for plan scope
    artifact: "<original accepted task or plan artifact>",
    targetBranch,
    reason: "Record the finalized reviewed landing.",
  })
```
