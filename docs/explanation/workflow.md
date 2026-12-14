# How the workflow works

LAZERS separates judgment from task state. Architect makes decisions that need context. The runtime owns scheduling and lifecycle transitions.

```mermaid
flowchart LR
  U["You: request and review"] --> A["Architect: plan and decide"]
  A --> R["LAZERS runtime: admit and schedule"]
  R --> W["OpenCode worker: implement and report"]
  W --> R
  R --> A
  A --> U
```

## You set the goal

Describe the requested behavior and any important limits, or provide a plan. OpenCode permissions govern tool calls and workspace access. Architect integrates authorized work; you review the result and decide when to publish it.

Local integration is the default. To publish, ask for a GitHub PR or a stack, or set that expectation in the project instructions. An independent task gets a standalone PR against the remote default branch. Convert that PR to a stack when another task needs its unmerged changes. For a stack, say whether the ready bottom PR can land separately or the stack must land together. Opening a PR leaves the merge decision with you unless you authorize automatic landing. The plugin provides the [GitHub delivery guide](../../src/guidance/planning-github.md) as the native OpenCode skill `lz-gh-stack`. The Architect can also retrieve it with `lz-plan-draft` using `action: "guide", topic: "github"`.

A new task can build on the reviewed top of an existing stack, including a task from an earlier plan. Other tasks with no code dependency can run in parallel even when they touch the same files. Each stacked task carries its own PR identity. Ask the Architect to inspect the stack, change the proposed landing to a specific PR, or hold it. Selecting the third PR in a five-PR chain lands the first three when the merge is submitted and accepted. The watcher reads the ordered stack once per poll and tracks which members GitHub actually merged.

## Architect plans the work

Architect checks the request or supplied plan against repository context, resolves material questions, and defines task acceptance before dispatch. It offers brainstorming when direction remains open and preserves decisions you already made. One task can cover a coherent change. A plan can split independent work and record dependencies.

Architect reviews returned work and chooses repair, retry, or replanning when new evidence needs judgment. Routine lifecycle transitions do not call a model.

## The runtime manages task state

The runtime admits plans, resolves workers and resources, dispatches eligible tasks, runs required checks, and records evidence. It preserves task and attempt history across retries.

Independent tasks on distinct PR targets can edit overlapping files in their own OpenCode-managed worktrees. Tasks writing to the same target or shared checkout serialize. The runtime applies configured verification timeouts and does not treat a worker report as acceptance.

Outcome notices stay durable in the runtime queue while a plan's current Architect is unavailable. When a replacement Architect is available, the notices follow the plan and are coalesced into one notice summarizing each plan's latest outcome; queued copies in the former Architect's inbox are cancelled. If no live Architect can be found or created, notices remain queued and delivery retries on later passes. A user-set Architect-contact pause keeps every notice queued until it is lifted.

## Workers implement and report

Each worker runs as a native OpenCode session. Workers implement their assigned task, run its checks, and return changed files, evidence, and unresolved issues. The runtime records the result for Architect review.

## Acceptance and integration are separate

Acceptance records whether the task meets its checks and decisions. Architect reviews accepted work and handles integration. LAZERS does not merge or publish a change just because a worker reports completion.

Before recording a task, plan, batch, managed-target or legacy-trunk landing, Architect stages the
accepted candidate with `lz-integration-review`. The registered native Auditor reports findings,
fixes and selected behavior checks. Architect reads the report, merges the reviewed commit and
records the integration, which is the final judgment. A changed candidate needs review again;
unrelated commits on the target do not. See the
[integration-review runbook](../../src/guidance/integration-review.md).

After acceptance, Architect owns the decision: stage and start the review, read the Auditor's
candidate report, address any findings, merge its final commit into the target, then record
`integrated` with a reason. The runtime runs and tracks the bound Auditor, checks that its reviewed
commit is on the target, and records the result. The Auditor supplies evidence; its report is not
the integration decision.

The Tasks label **Integrated** means LAZERS has recorded that integration; **Accepted** means it
is still awaiting integration. For GitHub delivery, a PR is **Merged** only when the runtime
observes GitHub's merge state. **Open** or **Ready to merge** is not merged. A worker finishing or
an open PR does not by itself mean the task is integrated.

For troubleshooting GitHub PR delivery, see the
[PR delivery troubleshooting guide](../reference/pr-delivery-troubleshooting.md).

## Current limits

The v0.1.0 runtime does not dispatch dedicated investigator or researcher roles. Architect can use normal OpenCode tools for repository work and research.

Model cost estimates depend on measured usage and configured price sources. Missing usage or prices stay unknown. The provider budget indicator reports provider usage; it does not enforce a budget.
