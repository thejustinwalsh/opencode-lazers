## Showing a stored plan

The returned breakdown and link identify the stored revision. When execution is already authorized and no material decision remains, `lz-plan-task` can task it now. A deferred review or merge decision applies at the stage the owner specified.

For a requested plan review, show the breakdown and plan link. LGTM can start `lz-plan-review`; “just task it” skips review. Revise with `lz-plan-draft` using the same `planningID` and the revision you edited. If a newer revision exists, reconcile your changes against it. The result's `validation` identifies incomplete drafts to fix before tasking.
