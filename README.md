# LAZERS

Turn a feature request into tracked work in OpenCode.

LAZERS adds an Architect agent, a task runtime, and Desktop panels to OpenCode. Architect is the LAZERS role in the agent picker. It defines the work. The runtime schedules native OpenCode workers, records checks, and returns results for review. An optional per-project limit in Settings caps delegated agents (Implementors, Auditors and native subagents); Architect work is not counted.

See the [latest release](https://github.com/thejustinwalsh/opencode-lazers/releases/latest) for OpenCode compatibility, changes, and upgrade details.

Select Architect in OpenCode to start a task. The runtime assigns Implementor, Auditor and Verifier to the task’s current phase. If your OpenCode configuration customizes `lazers-verifier` or `lazers-implementor`, rename those configuration keys to `verifier` or `implementor` for new sessions. LAZERS carries its saved model assignments and project instructions forward.

## Start here

- [Complete a first task](https://github.com/thejustinwalsh/opencode-lazers/blob/main/docs/tutorials/first-task.md) in an OpenCode project.
- [Install or upgrade LAZERS](https://github.com/thejustinwalsh/opencode-lazers/blob/main/docs/how-to/install.md) with OpenCode's plugin installer.
- [Find the user controls](https://github.com/thejustinwalsh/opencode-lazers/blob/main/docs/reference/user-controls.md) for tasks, models, and local features.
- [Roll out and probe delegated-agent capacity](https://github.com/thejustinwalsh/opencode-lazers/blob/main/docs/how-to/delegated-agent-capacity-rollout.md) across worktrees and native helpers.
- [Understand the workflow](https://github.com/thejustinwalsh/opencode-lazers/blob/main/docs/explanation/workflow.md) across Architect, the runtime, workers, and you.
- [Read the changelog](https://github.com/thejustinwalsh/opencode-lazers/blob/main/CHANGELOG.md) for published fixes and features.

LAZERS runs through OpenCode's service and Desktop. It does not need a separate LAZERS service. Local inference is optional.

## Choose how to deliver

Choose between a shared checkout, independent worktrees, and dependent PRs in the [delivery modes guide](docs/reference/delivery-modes.md).

## For contributors

Read the [contributor contracts](https://github.com/thejustinwalsh/opencode-lazers/blob/main/docs/reference/contributor-contracts.md) before changing product behavior. Use [DESIGN.md](https://github.com/thejustinwalsh/opencode-lazers/blob/main/DESIGN.md) for panel design work.
