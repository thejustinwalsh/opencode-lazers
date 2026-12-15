# Complete your first task

Install LAZERS using the [current installation instructions](../how-to/install.md), then restart OpenCode Desktop and its service.

1. Open a project in OpenCode Desktop.
2. Start a session in that project.
3. **Optional: Set up project verification.** Run `/lz-setup` from your project session. It opens a separate Architect session to discover your project's commands and try them in a temporary worktree. If you skip setup, continue to step 4.

   In **Settings → LAZERS → Projects → your project → Verification**, look for the saved profile revision and the proof date, if recorded. Expand **Advanced profile details** to see which commands are **Proven**, **Failed**, or **Not run**. For a **Failed** proof, use any exit code or output shown to correct the problem. For a **Not run** proof, complete any missing prerequisites. Then choose **Run setup again**. If setup stopped before saving a profile, check the setup session for what went wrong and choose **Set up** to retry. Of the profile's install and fix commands, only proven ones run unattended.

   Architect can use the saved profile to choose focused checks for your task. A passing setup proof records what ran during setup; it doesn't tell you whether the project is healthy now or whether your task passed. The task's **Checks** lists its declared commands; use **Open in Trajectory** to see what ran and how it turned out.

4. In the project session you opened in step 2, select **Architect** from the agent list.
5. Describe one small change and its expected result.

For example, ask: “Add a clear empty state to a list. Show ‘No tasks yet.’ Keep the existing actions. Add a focused behavior check.”

Architect inspects the project and defines the task plan. Architect asks a focused question when a missing choice changes requirements, scope, acceptance, or checks.

The runtime admits the plan and starts eligible work when Architect submits it. Open **Tasks** from the session panel menu, or run `/lz-tasks`. Choose **This session** or **Project tasks**, then select your task to inspect its **Done when** checklist, activity, **Checks**, and result below the divider. Expand **Checks** to review the verification commands; use **Open in Trajectory** to inspect attempt checks and their results.

An outlined check on the task row means **Accepted**: its result is accepted but not yet integrated. A filled green check means **Integrated**: Architect has reviewed and recorded integration. A worker report or open PR alone is not integration. See [how acceptance and integration differ](../explanation/workflow.md#acceptance-and-integration-are-separate).

If the task disappears from **Open** after acceptance, switch the **Tasks** state filter to **All** to find it again.

**Finish locally:** Review the result and checks, then ask Architect to integrate the change. In **Tasks**, look for **Integrated**.

**If you choose GitHub delivery:** Ask Architect for a PR. In **Tasks**, open it from the collapsed task row using its PR icon, then confirm GitHub shows **Merged**.

See the [user controls reference](../reference/user-controls.md) for Tasks, Radar, Trajectory, and Models.
