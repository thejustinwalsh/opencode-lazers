# Native integration review

`lz-integration-review` sits between accepted implementation work and an Architect's
`lz-plan-command` integration receipt. The Architect stages a candidate, the runtime runs the
registered native Auditor, and the Architect's `integrated` command is the final judgment.
`recordIntegration` requires a completed review for task, plan, batch, managed-target and
legacy-trunk landings, in the transaction that records the landing.

## Lifecycle

`lifecycleMachines.integrationReview`:

```text
staged -> running -> reported -> landed
             |  ^       |
             v  |       v
           stopped   rejected        stopped | reported | rejected -> running (a new round)
                                     any unlanded state -> superseded
```

Capacity waits, worktree creation and prompt delivery are facts of their own rows, not states.
Commands only record what the Architect asked for. Every scheduler tick runs
`IntegrationReviewExecution.advanceAll`, before plans are stepped, and moves a running round from
what the journal and host show:

| Observed                                  | Step                                                          |
| ----------------------------------------- | ------------------------------------------------------------- |
| No worktree                               | Journal effect, then `reconcileWorktreeEffect` creates/adopts |
| No session, or this prompt ID not seen    | Wait for a capacity slot, create the session, send the prompt |
| Prompt seen, session has native activity  | Wait                                                          |
| Prompt seen, session quiet, no report     | `stopped`                                                     |
| Report tool called by the review session  | `reported`                                                    |
| Session archived or gone after its prompt | `stopped`                                                     |
| Plan cancelled                            | `superseded`; a busy session is interrupted                   |

A reload resumes at the same row. A lost response is observed by its recorded ID: the worktree path,
the session ID or the prompt ID, which the host admits once.

| Concern                    | Owner                                                                     |
| -------------------------- | ------------------------------------------------------------------------- |
| Candidate, report, rounds  | `runner_integration_reviews`                                              |
| History                    | `RunnerStore.record`, event `INTEGRATION_REVIEW`                          |
| Request replay/conflict    | `RunnerStore.command`                                                     |
| Worktree                   | `RuntimeJournal` effect `integration-review-worktree`, ordinary cleanup   |
| Slot                       | `DelegatedAgentCapacity`; `nativeChildLifecycle` frees it when idle       |
| Architect notice           | `RuntimeJournal.outcome` with status `integration-review`                 |
| Task attempts, preparation | Not reused: a review attempt would replace the accepted attempt as latest |

A failed worktree supersedes its effect and stops the review; it never holds the plan.

## Candidate

A stage records the plan, scope, participants (task, accepted attempt, artifact, base), declared
checks, target branch, the candidate commit and the baseline where it left the target. The candidate
may be reviewed before it is on the target; `proofForArtifact` proves each participant is in it.
Staging the same candidate joins its open review; a changed one supersedes it.

## Report

The Auditor calls `lz-report-integration-review`; the input schema is
`IntegrationReviewReportSchema`, and only the review's own session may report. Findings and fixes
merge with earlier rounds. Validation runs once, at submission: the final commit is the clean
worktree HEAD and descends from the candidate, every fix lies between the candidate and the final
commit, every declared check is selected, omitted with a reason or uncertain, and each participant
and the combined candidate have a selected check when they declare any. Anything missing is stored
in `problems` and returned to the Auditor, which can correct it in the same turn.

## Landing

Git facts are proven before the transaction and the review row is re-read inside it:

```text
report recorded, no problems
participants' attempts and artifacts = the landing's
baseline is an ancestor of the managed target's recorded head
final commit is an ancestor of the target head
```

Unrelated target movement passes. The other open reviews of the landed scope are superseded.
Re-recording an already recorded plan landing keeps its review, and a landing recorded before this
feature never needs one. A settled review (`landed`, `rejected`, `superseded`) releases its worktree
through ordinary cleanup once its session is quiet and clean. Its unmerged fix commits leave with
it only under `refs/lazers/integration-reviews/<reviewID>/<head>`, recorded in the removal receipt,
which keeps them through removal and GC without accepting or landing them. When that ref cannot be
written, the worktree is preserved and the plan's cleanup is blocked as for any unmerged worktree.

## Upgrade

The module installs before core activation. Generation 1 rows convert in place: thirteen states map
to seven, reports stay readable, and its history rows become `INTEGRATION_REVIEW` events.
Already integrated work gets no synthesized review.
