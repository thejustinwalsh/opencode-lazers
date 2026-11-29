# Plan-home contract

New public plan submissions bind to the creator's validated OpenCode session
workspace. The repository runtime and settings remain keyed by the canonical
project directory; a feature home is execution context, not a second project.

## Persisted facts

`PlanInput.home` records the immutable origin facts and selected initial home:

| Field              | Meaning                                                                              |
| ------------------ | ------------------------------------------------------------------------------------ |
| `directory`        | Canonical Git worktree root resolved from the creator session                        |
| `branch`           | Branch at submission, or `null` for detached HEAD                                    |
| `sourceHead`       | Committed HEAD at submission; never rewritten                                        |
| `sourceMode`       | Whether the admitted baseline came from home HEAD or an explicit historical baseline |
| `creatorSessionID` | Native session that supplied the home                                                |

The plan's `baseCommit` is the admitted source revision and stays pinned: isolated
attempts start from it and accepted artifacts are combined on it, whatever the
home's HEAD does later. When omitted publicly, it defaults to the creator home's
current HEAD. A previous attempt, landed prerequisites and a selected target's
current head supply newer reviewed source. A shared attempt starts at its
checkout unless the plan pinned an earlier baseline. `PLAN_HOME_OBSERVED` transitions
record changed `{ directory, branch, head }` observations without rewriting
origin history. Full `lz-inspect-plan` output groups those facts under
`planWorkspace.origin`, `executionHome` and `observed`.

PR/branch metadata remains in the existing integration-target store. Inspection
lists each plan task's selected target, its base/branch/optional PR metadata and
stored observed head. A target may be added after submission without changing
the plan's execution-home identity.

## Routing and safety

- Shared attempts use the saved home. Isolated worker/check worktrees continue
  to use the canonical repository's native worktree parent and returned native
  paths.
- Attempt/adoption conflicts use one physical-home key plus shared-checkout and
  write-scope rules. The runtime selector and Tasks projection use the same
  conflict function. Legacy plans without a binding remain in the canonical
  project domain.
- The home's path, repository and branch are checked when a shared attempt starts
  or moves there; a mismatch is an actionable hold. Owner recovery, commands,
  isolated dispatch, verification and finish do not depend on it, so switching a
  branch never strands other work. LAZERS never recreates the user's home. When it
  is gone, Git reads and a replacement Architect use the canonical project.
- A selected target supplies its current head while it still contains its selected
  base. A moved head is not a hold. Plan landing proves the artifact is contained.
  The recorded head is where landing lineage starts, and only a rewrite of it needs
  `reconcileTargetHead`.
- Siblings prepare concurrently and are admitted in candidate order.
- Cleanup removes only recorded, owned ephemeral resources. The canonical
  checkout and saved plan home are protected; their files, branch and PR
  association are not cleanup resources.
- Plan/PR comparison pins the selected target's recorded base and current local
  target-branch head. Without a target it compares the saved origin baseline
  (or explicit baseline) with the validated home HEAD. It does not require a
  combined plan artifact or present an unlanded worker artifact as landed
  target state. Each resolved comparison remains pinned when a later branch
  observation is made.

## Public symbols

The producer lives in `src/runner/plan-workspace/binding.ts`:
`PlanWorkspaceBindingSchema`, `capturePlanWorkspace`,
`observePlanWorkspace`, `planWorkspaceDirectory`, `planWorkspaceKey`, and
`physicalWorkspaceKey`. `RunnerStore.planWorkspaceKey()` exposes the same
stable identity to runtime reservations; `schedulingConflict()` is shared by
the runtime and Tasks projection.

Public entry points are `lz-submit-plan`, `lz-plan-task` for stored drafts,
Tasks **Start** (`TaskRuntime.startTask()`), and `lz-plan-command`. The command
action `integration-target` associates selected tasks with a branch/base and
optional PR; `integrated` records the guarded landing proof. `lz-inspect-plan`
reports origin, selected execution home, current observation, and per-task
targets.

## Verification evidence

`test/plan-workspaces/binding.test.ts` uses actual Git worktrees to exercise
creator validation, changing heads, branch mismatch, missing-home behavior,
public submission, manual Start, and simultaneous same-scope dispatch in two
distinct shared feature homes. `stored-tasking.test.ts` covers the stored-plan
entry point and home-derived default baseline. `native-flow.test.ts` restarts
with a missing owner, recovers from a caller in main, lands on an existing
feature-PR branch, and confirms that non-forced ephemeral cleanup leaves the
user home, branch, local preferences, and target association intact. The fixture
observes registrations with `git worktree list --porcelain` through the native
`RunnerHost.worktrees()` contract. `scheduling.test.ts` checks that the Tasks
blocker projection agrees with runtime home partitioning.
`src/code-review/comparisons/comparisons.test.ts` covers a progressing target
branch containing a landed task and Architect resolution while a separate
worker-only artifact is excluded from the pinned plan/PR range.

The plan's read-only OpenCode 2.4.1 capability probe found no native PR
operation; the inspected connected GitHub Copilot extension exposed model/OAuth
support, not PR lookup. The existing integration-target authority therefore
remains the selected local branch/PR linkage. This does not claim that every
host version lacks an integration.
