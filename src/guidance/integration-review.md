# Architect integration review

A task, batch or plan landing needs a completed managed Auditor review of its candidate. The
runtime runs the Auditor; you stage the candidate, read the report and make the final judgment.

| Step        | Call                                                                                            |
| ----------- | ----------------------------------------------------------------------------------------------- |
| Stage       | `lz-integration-review` `stage`: planID, accepted artifact, targetBranch, reason                |
| Start       | `start` with the reviewID. It returns at once; a notice arrives when the round reports or stops |
| Read        | `inspect`: findings, fixes, coverage, check results, `problems` and history                     |
| Ask again   | `resume`: the reason becomes the Auditor's instructions for the next round                      |
| Decline     | `reject`: findings, commits and worktree are kept; `resume` reopens it                          |
| Final judge | Merge the final commit, then `lz-plan-command` `integrated` with your reason                    |

An ordinary `integrated` retry while cleanup is blocked reuses its matching review receipt. To
deliberately record a new plan-level receipt, stage and complete a review for the current accepted
artifact and intended target, then pass its exact `integrationReviewID` to `integrated`. The review
must match the current plan scope, artifact, participants and command target. Its final commit
must be contained in the current target head. Earlier receipts remain readable but do not authorize
or veto a selection. An invalid selection never falls back to another review. This option does not
change task or batch landings.

Cleanup can report a superseded review's checkout as intentionally preserved while its Auditor
activity remains unsettled; that is still pending cleanup, not a completed retention decision. The
`worktree-remove` receipt's `maintenance` object distinguishes `worktree: "preserved"` with
`cleanup: "pending"` from a removed checkout. Unmerged review commits remain reachable through the
reported `retainedHead` ref after eligible worktree removal.

Stage options:

- Omit `taskID` for the combined plan artifact. Give `taskID` for one task, plus the complete
  `taskIDs` for a batch, and `attemptIDs` when a task has several matching accepted attempts.
- `candidate` is the commit the Auditor reviews. It defaults to the artifact, need not be on the
  target yet, and must contain every participant. For a batch, pass the composed commit.
- Staging a changed candidate supersedes the earlier open review of that scope.

`problems` lists why a report cannot land yet: open findings, failed or unaccounted checks,
uncertain coverage, uncommitted work. For missing review evidence, resume the Auditor with concrete direction. For
implementation changes, call `lz-plan-command` with `action: "request-changes"`, the
participating task ID and the finding. Runtime returns the task to its worker and
supersedes the old review. Stage the revised candidate after acceptance. A stopped round names its cause; resume continues in the same session when it
still exists, with the recorded report otherwise.

Findings and fixes accumulate across rounds: a round that only reruns checks keeps earlier fixes,
and an open finding stays open until the Auditor reports it fixed or withdrawn.

The landing checks that the same attempts land and that the target contains the review's final
commit. Unrelated commits on the target need no new review. Selecting or reconciling a target is
not a review.

```json
{
  "requestID": "stage-1",
  "action": "stage",
  "planID": "<plan>",
  "artifact": "<accepted artifact>",
  "targetBranch": "main",
  "reason": "Combined checkout change"
}
```
