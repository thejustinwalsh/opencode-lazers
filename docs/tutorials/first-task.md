# Complete your first task

Install LAZERS using the [current installation instructions](../how-to/install.md), then restart OpenCode Desktop and its service.

1. Open a project in OpenCode Desktop.
2. Start a session in that project.
3. For project verification, choose **Set up LAZERS for this project** in the command palette. Architect discovers the project commands and tests them in a temporary worktree. **Settings → LAZERS Verification** shows the saved checks and their setup results. Each task records its own check results in Trajectory.

4. In the project session you opened in step 2, select **Architect** from the agent list.
5. Describe one small change and its expected result.

For example, ask: “Add a clear empty state to a list. Show ‘No tasks yet.’ Keep the existing actions. Add a focused behavior check.”

Architect inspects the project and defines the task plan. Architect asks a focused question when a missing choice changes requirements, scope, acceptance, or checks.

The runtime admits the plan and starts eligible work when Architect submits it. Open **Tasks** from the session panel menu. Choose **This session** or **Project tasks**, then select your task to inspect its **Done when** checklist, activity, **Checks**, and result below the divider. Expand **Checks** to review the verification commands; use **Open in Trajectory** to inspect attempt checks and their results.

An outlined check on the task row means **Accepted**: its result is accepted but not yet integrated. A filled green check means **Integrated**: Architect has reviewed and recorded integration. A worker report or open PR alone is not integration. See [how acceptance and integration differ](../explanation/workflow.md#acceptance-and-integration-are-separate).

If the task disappears from **Open** after acceptance, switch the **Tasks** state filter to **All** to find it again.

**Finish locally:** Review the result and checks, then ask Architect to integrate the change. In **Tasks**, look for **Integrated**.

**If you choose GitHub delivery:** Ask Architect for a PR. In **Tasks**, open it from the collapsed task row using its PR icon, then confirm GitHub shows **Merged**.

Select **Changes** on a task with recorded work to inspect changed declarations and direct callers. File links open the current workspace or session diff. See the [user controls reference](../reference/user-controls.md) for all panels.
