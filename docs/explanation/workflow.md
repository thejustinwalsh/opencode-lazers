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

Architect reads the relevant source, tests, and earlier decisions. It uses that evidence to answer technical questions and chooses routine implementation details. When a choice about intent, behavior, scope, or acceptance remains open, Architect asks you through OpenCode’s `question` tool. It also asks for access it cannot obtain itself.

For example, the Dashboard has a shared project selector. Switching between Tasks and Agents changes only one pane. Architect can establish both facts from the code. Whether the tabs belong in the global toolbar or directly above that pane is a design choice. Once you choose a layout, Architect can specify the check that switching tabs preserves Radar and the selected project.

A clear request can go directly to a task. If the direction is open, Architect can offer a [brainstorm](../../src/guidance/planning-brainstorm.md), explain the options, and recommend one. For larger changes, Architect breaks the work into tasks with acceptance criteria and records dependencies between them.

### Questions during plan review

Reviewers can raise questions about a draft. Architect uses [`lz-plan-resolve`](../../src/guidance/planning-resolve.md) to record how it resolved each one.

| Source of the answer           | What Architect records                                       |
| ------------------------------ | ------------------------------------------------------------ |
| Code or existing requirements  | The answer and its technical basis                           |
| An earlier reply from you      | The answer and a quotation from the original message         |
| A duplicate question           | A reference to the question it merged into                   |
| An unresolved product decision | The question for you, followed by your answer when available |

The resolver checks quotations against the cited messages. It groups questions referred to you in one batch, ordered by design, scope, then detail. For example, in the integration review plan, Architect reused an earlier decision about which Auditor assignment to use. One open policy question was which checks to rerun after an Auditor repair. The chosen policy covered affected task checks and combined integration checks.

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
