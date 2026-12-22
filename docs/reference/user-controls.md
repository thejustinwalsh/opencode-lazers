# User controls

## Architect

Select **Architect** from OpenCode Desktop's agent list. Describe the feature or change you want. Architect plans the work and requests runtime dispatch when the plan has enough detail.

After a task is accepted, its row reads **Accepted** and **Progress** stays at **Review** while the bound Architect reviews the result and decides the next action. The runtime wakes that Architect session with the accepted result; choose **Open Architect** in the task's actions to open the session.

OpenCode permissions still control native tools and file access. Answer any permission prompt that OpenCode shows.

## Dashboard and Plan

**Dashboard** opens from the sidebar. Choose a server and a project or **All projects**. Radar Flow stays visible when you switch between **Tasks** and **Agents**. On narrow windows the panes stack vertically. Dashboard model assignments apply to all projects. Use Agents in a project session for project overrides.

**Plan** lists plans in the current session. Select a plan to see its revision, state and breakdown. Architect can submit a simple task directly, so some sessions have tasks without a draft.

## Tasks

Open **Tasks** from the session panel menu. Choose **This session** or **Project tasks**. Search tasks and filter by task state: **Open**, **Queued**, **Running**, **Blocked / waiting**, **Paused**, **Completed**, **Accepted**, **Integrated**, **Failed / exhausted**, **Cancelled**, or **All**. The header counts the tasks in the current filter.

The list is flat and ordered by priority; a task's priority number is in its details. Use the chevron to expand a task's dependencies in place. The glyph at the end of a row is its state: an outlined check is accepted, and the filled green check is integrated. **All** lists open work first, then accepted, integrated, failed and cancelled tasks.

On a collapsed row with an attached GitHub PR, its icon appears beside the task-state glyph. Hover to see the PR number and status—**Merged**, **Closed**, **Checks failed**, **Draft**, **Ready to merge**, **Open**, or **Attached**—or click to open that PR in the system browser without expanding the row.

Select a task to review its objective, done-when checklist, dependencies, worker activity, checks, and result below the divider. Changing the filter keeps the selection. The panel offers **Start task** only when a plan can start under the runtime's rules.

The runtime schedules **Queued** work: it checks plan eligibility, dependencies, and capacity before assigning a worker. On a **Waiting**, **Blocked**, or **Paused** row, hover the state glyph to read its state and recorded reason. Select the task to see its hold-reason callout and **Waiting on** task and plan blockers; see **Delegated-agent capacity** below for capacity-only waits.

## Changes

Open **Changes** on a task to compare its recorded revisions. The panel groups changed declarations by signature, body, addition, removal, move, rename, and formatting. Expand a declaration to see its references. Select a path to open the matching session diff or jump to the line in the current workspace. Difftastic highlights changed signature tokens when structural analysis is available. The file list contains links to the current checkout. For a live assignment, choose committed, staged, unstaged, or untracked work.

Tree-sitter analyzes up to the first 64 changed paths in alphabetical order per comparison side. When files are skipped, the heading shows the number analyzed and the total. The file list still pages through all changed paths.

**Direct callers** traces local calls and named relative imports in changed JavaScript and TypeScript files. In Rust it follows direct calls, explicit module paths, associated functions, and named imports in conventional crate layouts. It skips dynamic dispatch and unchanged files. **Open session diff** opens OpenCode’s own view of the current session, which can differ from the pinned task revisions. **Run checks** requests analysis findings separately.

## Integration and GitHub delivery

**Accepted** means the task passed its required checks. The bound Architect reviews the result and checks, then requests changes or stages and starts an integration review with `lz-integration-review`. Once started, the runtime dispatches an Auditor to review the candidate and report findings. The Architect makes the integration decision.

PR Watch polls tracked PRs. The bound Architect addresses actionable feedback, investigates required checks that still fail after any configured retry, and handles review-setup problems. A human reviewer gives any required approval or updates an outstanding change request. For authorized automatic delivery, PR Watch checks the current head, reviews and required jobs. If GitHub auto-merge is unavailable, the runtime can merge a ready PR using the configured fallback method. A merged PR still needs local closeout. The **GitHub delivery** section in task details links to the PR and shows its current GitHub status. **Progress** shows LAZERS integration and closeout.

## Radar and Trajectory

Open **Radar** from the session panel menu to watch live session activity. **Monitor** lists each session's role, task, model and effort, state and current tool calls, with workers indented under their Architect. **Map** draws the same sessions as a tree from you to the Architect to its workers. **Flow** shows where the work is going right now: sessions on the left, the models, files and tools they are calling on the right, with a live feed and per-model usage below; select a session or a destination to dim everything else and filter the feed. To observe runtime state charts, enable LAZERS Developer Mode in Settings and open the inspector. Choose **This session**, **Project**, or **Project · all sessions**. Select a session, call or event to open its details below the divider, then open its worker, task or trajectory. The connection reads **Live**, **Reconnecting** or **Offline**. Idle sessions are hidden by default; the summary line says how many (`N idle hidden`) and shows them on request, and ⋯ has **Show idle sessions**.

Open **Trajectory** from the session panel menu to inspect a task's attempts, tool calls, file activity and checks on one timeline. The graph shows the current window of recorded events; use Previous or Next to inspect the remaining windows. Zoom, fit, or expand the timeline to inspect overlapping activity. Select a mark to see the recorded timing, status and available evidence. **Open task** shows the task in Tasks. Task links in other LAZERS panels can open the matching trajectory.

## Agents

Open **Agents** from the session panel menu.

**Compare** plots models by cost and tokens per accepted task from your runs, or by public benchmark and list price under **Benchmark**. Prices come from OpenRouter, OpenCode and models.dev in that order; models.dev needs no key. Public coding scores come from Epoch AI (no key). OpenRouter supplies the Artificial Analysis Engineering Index when connected. The chart names the selected score. Epoch AI data is credited as "Epoch AI · CC BY 4.0" with its snapshot date wherever it is shown. Beside each score, "Public benchmark" in the selected model's details lists the benchmark rows and how many benchmark rows matched a catalog model; the names that did not match are one level down. Filter by persona or task kind. Select a model to see its price, results and an **Assign to** button; the estimate basis, runs and the chart's data table are in the disclosures below. A model catalog or price lookup does not start inference.

The **Benchmark** view shows models matched to published scores. LAZERS checks for newer scores daily when model evidence is used. Select **Refresh benchmarks** to check immediately, update prices, and rebuild the comparison. An empty OpenRouter response keeps any previously downloaded scores.

**Assignments** sets the model and reasoning effort for Architect, Implementor, Auditor and Planning agents. You can set defaults across projects or override them for one project. Implementor also supports routes by task kind. Planning agents and task kinds without a route use the Implementor model. Running workers keep their assigned model.

In the session panel, **All projects** sets shared assignments and **This project** overrides them. A running worker keeps its assigned model.

Assign a vision-capable model to **UI** for wireframes, design interpretation and first implementations from visual references. With a decision model selected, the dispatcher can choose that assignment from the task’s objective and acceptance criteria. Routine page reflow and component cleanup can use the general **Implementor** with the task’s suggested skills.

During project setup, the Architect reads your installed OpenCode skills and the files and directories in your checkout. It saves project-specific assignments, including custom skills. Workers automatically receive assignments that match their edit or create scope and are still installed. Matching a configured project uses zero model calls. Run `/lz-update-skills` after adding skills or reorganizing the repository. When you open a session for a configured project, Desktop offers a review if the map is missing or at least 30 days old. Selecting the action starts the Architect. [How scoped skill suggestions work](../../design/scoped-worker-skills.md)

## Automations

In OpenCode Desktop 2.4.3 or later, open **Automations** from the sidebar. Create a schedule with OpenCode's `/automation` command. Use a Shell action to update an output file, Code Mode to call tools and save `state` across runs, or a prompt action when the job needs a model.

To get a fresh Architect on every run, ask in the project chat, “Every weekday at 9 AM America/Detroit, start a fresh LAZERS Architect and ask it to review the backlog.” OpenCode schedules a Code Mode call to `lz-start-architect`. Each run opens its own top-level Architect session in the automation's project.

## Task details

Select a task and expand the header below the list. Drag the divider to resize the details. **Sessions** links to the Architect and worker. **Checks** shows declared checks and recorded results. **Open in Trajectory** opens the event timeline.

## Settings

**Settings → LAZERS** contains project settings, capacity limits, review timing and history retention. **Plan workspace mode** sets the project default. Isolated tasks run in separate worktrees. Shared tasks write to one checkout in sequence. **Share tracked files in worktrees** enables [copy-on-write checkout creation](../how-to/install.md#optional-copy-on-write-worktrees).

**Runtime and review** sets the poll interval, reviewer discovery window, grace period for missing reviewers or jobs, and feedback debounce in seconds.

Project review settings include **Required human approvals**, **Draft checks**, **Retry test jobs**, **Reviewer apps** and **Fallback merge method**. Draft checks are GitHub job names that must pass before requesting review. Retry test jobs identifies failed jobs eligible for one retry. Reviewer apps lists accounts such as `@pullfrog` that PR Watch can mention when a review is missing. Repository rules still apply.

**LAZERS Gambits** shows package use, research status and the configured builder. **Initialize** starts research. **Review now** requests a new review. **Weekly** and **Off** control scheduling. Task guidance has a separate delivery switch.

**LAZERS Developer** opens the [local XState inspector](../how-to/xstate-inspector.md). **LAZERS Usage** controls the usage ring and token speed.

**Comment skip confidence** defaults to 0.95. With an external decision model selected, LAZERS skips an Architect wake when the model scores the entire comment batch as informational at or above this cutoff. Leave the field blank to disable classification. Formal change requests, unresolved threads, incomplete comment text, and model failures take the usual Architect route. Ask the Architect to review recent comment decisions and recommend a range after several PRs land.

Choose **Set up LAZERS for this project** in the command palette. The command starts an Architect setup session. **Update project skill assignments** reruns skill selection.

**Experimental setup card.** Enable **OpenCode → Settings → Experimental → MCP Apps** and add `"setupMcpApp": true` to the existing LAZERS plugin entry's `options`. This preview requires Bun on the OpenCode service machine. Architect can show one setup choice, its proposed settings and recorded proof activity inline. Answer in OpenCode's native question form. Refresh to read current status. During a visible proof, the card can keep refreshing for up to two minutes. Profile changes still go through the Architect or the Settings editor.

In **Settings → LAZERS Verification**, choose **Edit profile → Edit full profile JSON** to set the Fallow analysis budget. Set `"fallowTimeoutMs": 1800000` for 30 minutes or `"fallowTimeoutMs": null` to run until completion or cancellation. Leave the field out to use the default for each Fallow operation. This budget includes WebAssembly startup.

In the same profile, set `"installTimeoutMs": 1800000` to give each dependency install 30 minutes. Omit it or set it to `null` to let installs run until completion or cancellation. Task and plan checks can set their own inactivity or hard limits.

Verification commands run from the project checkout under non-interactive `/bin/sh`. Keep the package manager in `toolchains` so LAZERS can identify its lockfile and dependencies. Declare `volta` or `mise` alongside it, then specify the launcher in `install` and the relevant checks. For example, use `volta run yarn install --immutable` or `mise exec -- yarn install --immutable` in a modern Yarn project. Use `mise run` for a named mise task.

List `VOLTA_HOME`, `MISE_DATA_DIR`, or `NVM_DIR` in `env` when checks need the corresponding manager's installed tools. For nvm, source the installed `nvm.sh` and run `nvm use` in the same command as the package manager. For a Python virtual environment, create it during install and call the checkout-relative interpreter in checks.

While an Architect is proving a profile, open another session in the same project and ask it to call `lz-project-profile` in `show` mode. `runningProofs` reports the current step, its start time, and the latest complete output line when the command has produced one. Stop the setup turn to cancel its command and clean up the temporary worktree. If the test suite is long, pass a small test file in `proofTargets` during setup. The saved verification command still runs the full suite.

In **LAZERS → Decision model**, choose **Architect** or **External model**. An external model requires a provider and model ID. The selected model provides planning advice and advisory task and handoff review. OpenCode sends the relevant request or review text to that provider. With **Architect**, the Architect handles planning and review. Existing Local D1 selections resolve to **Architect** until you choose a model.

For a newly routed native worker or integration Auditor turn, the role tool first returns the mechanical check results and asks for the agent’s self-evaluation packet. The configured decision model reviews that packet. **Architect** records the authored packet for handoff without an external decision request. The LAZERS plugin option `completionFailureLimits` accepts a positive integer per native agent ID, for example `{"implementor": 5, "auditor": 3}`. The default is five. Each new route freezes its limit. One actionable check failure or one Jev request for revision spends one failure. At the limit a mechanical failure requires an Architect decision, while a Jev revision accepts the authored packet with concerns.

Agents can use `lz-decide` from Code Mode for typed judgments over a short excerpt or a set of facts. Batch independent questions over the same facts in one call. Use the returned probabilities to decide when to check the source or ask for clarification.

### Local inference on older OpenCode versions

The LAZERS voice plugin, including local-model dictation and read aloud, was retired in the native OpenCode 2.6 port. Existing installations of the Solid-based plugin can still manage their downloaded models in their original settings page.

### Delegated-agent capacity

**Project concurrency limit** in **Settings → LAZERS** applies across a project’s checkouts and worktrees. Implementors, Auditors and native helpers from other counted sessions use slots. Architect’s direct research and review helpers are exempt. A task that Architect takes over keeps its slot. Global and branch-root limits also apply. Lowering a limit leaves active work running. The scheduler starts eligible queued tasks as slots open. Use `lz-inspect-plan` to see which tasks are waiting and why.

For example, in an admitted, unpaused plan with no other blockers, setting **Project concurrency limit** to 1 lets Task A occupy the slot while otherwise eligible Task B stays **Queued** in **Tasks**. Select B and expand **Identifiers** to copy its **Plan** and **Task** IDs. In the Architect session, use the compact `lz-inspect-plan` view with `planID` and find B by `taskID`: its `reason` reports “Waiting for delegated-agent capacity (1 of 1 slots in use).” This capacity-only reason is not shown in the Tasks inspector. When A releases the slot, a later scheduler pass can admit B if it is still eligible.

Task creation and queueing remain available at the limit. Idle task workers and workers waiting for a question or permission release their slots without losing their assignments. A resumed worker acquires a slot before its next primary model request. Running background work keeps its slot.

### Provider usage in the session header

**Show usage ring** shows or hides the session-header ring. Choose **OpenRouter** or **OpenCode Go** as the provider. The page shows only that provider's setting: the **Weekly budget** for OpenRouter, or the **Monthly** or **Rolling 5-hour** allowance for Go.

The ring reads provider usage. It does not enforce a budget or change model routing. It is neutral under budget, amber from 80 %, and red at or over budget. The OpenRouter weekly budget sets the display scale only. OpenRouter counts the configured key's credit and BYOK spend from when LAZERS first saw it that week, not account-wide spending. Until there is a reading the ring is dashed and shows no amount.
