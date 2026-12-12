# Complete your first task

Install LAZERS using the [current installation instructions](../how-to/install.md), then restart OpenCode Desktop and its service.

1. Open a project in OpenCode Desktop.
2. Start a session in that project.
3. Select **Architect** from the agent list.
4. Describe one small change and its expected result.

For example, ask: “Add a clear empty state to a list. Show ‘No tasks yet.’ Keep the existing actions. Add a focused behavior check.”

Architect inspects the project and defines the task plan. Architect asks a focused question when a missing choice changes requirements, scope, acceptance, or checks.

The runtime admits the plan and starts eligible work when Architect submits it. Open **Tasks** from the session panel menu, or run `/lz-tasks`. Choose **This session** or **Project tasks**, then select your task to inspect its **Done when** checklist, activity, **Checks**, and result below the divider. Expand **Checks** to review the verification commands; use **Open in Trajectory** to inspect attempt checks and their results.

An outlined check on the task row means **Accepted**: its result is accepted but not yet integrated. A filled green check means **Integrated**: Architect has reviewed and recorded integration. A worker report or open PR alone is not integration. See [how acceptance and integration differ](../explanation/workflow.md#acceptance-and-integration-are-separate).

Read Architect’s final report and review the changed files and check evidence. You decide whether and when to publish the result.

See the [user controls reference](../reference/user-controls.md) for Tasks, Radar, Trajectory, and Models.
