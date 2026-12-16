# User controls

## Architect

Select **Architect** from OpenCode Desktop's agent list. Describe the feature or change you want. Architect plans the work and requests runtime dispatch when the plan has enough detail.

After a task is accepted, its row reads **Accepted** and **Progress** stays at **Review** while the bound Architect reviews the result and decides the next action. The runtime wakes that Architect session with the accepted result; choose **Open Architect** in the task's actions to open the session.

OpenCode permissions still control native tools and file access. Answer any permission prompt that OpenCode shows.

## Tasks

Open **Tasks** from the session panel menu, or run `/lz-tasks`. Choose **This session** or **Project tasks**. Search tasks and filter by task state: **Open**, **Queued**, **Running**, **Blocked / waiting**, **Paused**, **Completed**, **Accepted**, **Integrated**, **Failed / exhausted**, **Cancelled**, or **All**. The header counts the tasks in the current filter.

The list is flat and ordered by priority; a task's priority number is in its details. Use the chevron to expand a task's dependencies in place. The glyph at the end of a row is its state: an outlined check is accepted, and the filled green check is integrated. **All** lists open work first, then accepted, integrated, failed and cancelled tasks.

On a collapsed row with an attached GitHub PR, its icon appears beside the task-state glyph. Hover to see the PR number and status—**Merged**, **Closed**, **Checks failed**, **Draft**, **Ready to merge**, **Open**, or **Attached**—or click to open that PR in the system browser without expanding the row.

Select a task to review its objective, done-when checklist, dependencies, worker activity, checks, and result below the divider. Changing the filter keeps the selection. The panel offers **Start** only when a plan can start under the runtime's rules.

The runtime schedules **Queued** work: it checks plan eligibility, dependencies, and capacity before assigning a worker. On a **Waiting**, **Blocked**, or **Paused** row, hover the state glyph to read its state and recorded reason. Select the task to see its hold-reason callout and **Waiting on** task and plan blockers; see **Delegated-agent capacity** below for capacity-only waits.

**Accepted** means the worker is done, not that the task is integrated. The bound Architect reviews the result and checks, then requests changes or stages and starts an integration review with `lz-integration-review`. Once started, the runtime dispatches an Auditor to review the candidate and report findings. The Architect makes the integration decision.

PR Watch polls tracked PRs. The bound Architect addresses actionable feedback, investigates required checks that still fail after any configured retry, and handles review-setup problems. A human reviewer gives any required approval or updates an outstanding change request. When the current PR is ready to merge, PR Watch wakes the Architect to act on your existing authorization or ask for a missing decision. After GitHub confirms the merge, LAZERS wakes the Architect to finish the integration. The **GitHub delivery** section in task details links to the PR and shows its current GitHub status. **Progress** shows LAZERS integration and closeout.

## Radar and Trajectory

Open **Radar** from the session panel menu, or run `/lz-radar`, to watch live session activity. **Monitor** lists each session's role, task, model and effort, state and current tool calls, with workers indented under their Architect. **Map** draws the same sessions as a tree from you to the Architect to its workers. **Flow** shows where the work is going right now: sessions on the left, the models, files and tools they are calling on the right, with a live feed and per-model usage below; select a session or a destination to dim everything else and filter the feed. The task lifecycle diagram is in the ⋯ menu. Choose **This session**, **Project**, or **Project · all sessions**. Select a session, call or event to open its details below the divider, then open its worker, task or trajectory. The connection reads **Live**, **Reconnecting** or **Offline**. Idle sessions are hidden by default; the summary line says how many (`N idle hidden`) and shows them on request, and ⋯ has **Show idle sessions**.

Open **Trajectory** from the session panel menu, or run `/lz-trajectory`, to inspect a task's attempts, tool calls, file activity and checks on one timeline. Long idle stretches are compressed into labelled breaks; hatched marks are recording gaps. Select a mark to see its command, timing and result. **Open task** shows the task in Tasks. Task links in other LAZERS panels can open the matching trajectory.

## Agents

Open **Agents** from the session panel menu, or run `/lz-agents`. The `/lz-models` shortcut also opens Agents.

**Compare** plots models by cost and tokens per accepted task from your runs, or by public benchmark and list price under **Benchmark**. Prices come from OpenRouter, OpenCode and models.dev in that order; models.dev needs no key. Public coding scores come from Epoch AI (no key). OpenRouter supplies the Artificial Analysis Engineering Index when connected. The chart names the selected score. Epoch AI data is credited as "Epoch AI · CC BY 4.0" with its snapshot date wherever it is shown. Beside each score, "Public benchmark" in the selected model's details lists the benchmark rows and how many benchmark rows matched a catalog model; the names that did not match are one level down. Filter by persona or task kind. Select a model to see its price, results and an **Assign to** button; the estimate basis, runs and the chart's data table are in the disclosures below. A model catalog or price lookup does not start inference.

The **Benchmark** view shows models matched to published scores. LAZERS checks for newer scores daily when model evidence is used. Select **Refresh benchmarks** to check immediately, update prices, and rebuild the comparison. An empty OpenRouter response keeps any previously downloaded scores.

**Assignments** lists the models LAZERS runs: **Architect**, **Implementor** (with its **UI**, **Systems** and **Small task / refactoring** kinds indented beneath it) **Auditor** and **Planning agents** (one route shared by the five hidden, read-only planning agents; unset, they use the Implementor's model). Select a row to change its model, effort and whether the choice applies to all projects or this project; a kind can also apply to one task. The word at the right of a row says whose model it is: `project`, `shared`, `OpenCode` (the agent's own OpenCode setting) or `default`. An agent route applies when LAZERS starts or continues an Architect session and to every Implementor and Auditor run, and takes effect on the next session without a restart; a model you pick yourself in the composer for a session you start still applies to that session. A kind with no route of its own uses the Implementor's model. New workers use the saved route; running workers keep theirs.

OpenCode's experimental **Settings → Roles** controls the native General and Explore subagents and session title generation. Use **LAZERS → Agents → Assignments** for LAZERS-managed roles and their project overrides. The **OpenCode** label identifies the native agent's configured model when LAZERS has no override.

Assign a vision-capable model to **UI** for wireframes, design interpretation and first implementations from visual references. With a decision model selected, the dispatcher can choose that assignment from the task’s objective and acceptance criteria. Routine page reflow and component cleanup can use the general **Implementor** with the task’s suggested skills.

During `/lz-setup`, the Architect reads your installed OpenCode skills and the files and directories in your checkout. It saves project-specific assignments, including custom skills. Workers automatically receive assignments that match their edit or create scope and are still installed. Matching a configured project uses zero model calls. Run `/lz-update-skills` after adding skills or reorganizing the repository. When you open a session for a configured project, Desktop offers a review if the map is missing or at least 30 days old. Selecting the action starts the Architect. [How scoped skill suggestions work](../../design/scoped-worker-skills.md)

In a project session, select an agent in **Agents → Assignments**, then choose **Edit instructions**. Add your text under **Project supplement** and select **Save**. Expand **Prompt layers** to see the combined saved instructions. The supplement applies to that agent's next turn in the project and its managed worktrees.

## Automations

In OpenCode Desktop 2.4.3 or later, open **Automations** from the sidebar. Create a schedule with OpenCode's `/automation` command. Use a Shell action to update an output file, Code Mode to call tools and save `state` across runs, or a prompt action when the job needs a model.

To get a fresh Architect on every run, ask in the project chat, “Every weekday at 9 AM America/Detroit, start a fresh LAZERS Architect and ask it to review the backlog.” OpenCode schedules a Code Mode call to `lz-start-architect`. Each run opens its own top-level Architect session in the automation's project.

## Details pane

Tasks, Trajectory, Agents and Radar show the selected item in a pane at the bottom of the panel: it starts collapsed to one header line with the item and its actions. Choosing an item, the chevron, a double-click on that line, or dragging its top edge opens it at the height you last expanded it to; the header stays pinned while only the body scrolls.

The selected task's details follow it live as its attempts, checks, and worker sessions change. Tasks remembers each session's view for each project and restores it when you return; use **Project tasks** to reach a task from any session, or open a task link to go straight to its details.

## Loading and connection

Every panel shows a placeholder of its layout while it first loads, and offers **Retry** if that takes longer than ten seconds. If the service reconnects, the panel keeps what it last showed, dimmed, under a banner with the time of the last update and **Retry**.

## Settings

Open **Settings → LAZERS** in OpenCode Desktop. Project verification and delivery controls come first. Provider usage, token speed, and Gambits are under **Advanced settings**. Local inference is optional.

In **Pull request reviews**, set the comment quiet period (60 seconds), GitHub poll interval (240 seconds), initial reviewer discovery (240 seconds), and extra wait for missing reviewers or jobs (240 seconds). These are personal defaults across projects on this OpenCode service. Save a blank field to restore its default. A zero quiet period delivers feedback on the first observation.

Under **Projects → PR rules for your project**, set the minimum human approvals (zero by default) and enter the exact GitHub job names that must pass before a draft can open for review. These checks apply to existing and future tracked drafts. Separately, list the GitHub Actions test jobs to retry once, separated by commas. Leave the list empty to disable retries. Enter app logins such as `@pullfrog` in **Mention review apps** to require their review and let PR Watch request it by comment if the app misses a ready revision. Separate multiple logins with commas. Leave the field empty to disable automatic mentions. The runtime keeps stricter task and GitHub review requirements. A failed or unavailable retry goes to the bound Architect. GitHub can also rerun jobs that depend on the selected test.

Under **Projects**, enable **Share tracked files in worktrees** for a project to use LAZERS' Git-compatible worktree strategy for its new Desktop and task worktrees. This setting is off by default and, while enabled, selects LAZERS' strategy over other worktree strategy registrations. Eligible tracked-file cloning occurs before OpenCode runs the project's native start command, which still runs once and retains its normal behavior. For task worktrees only, LAZERS may seed configured ignored caches after creation when no start command was configured or captured and the native project record stayed unchanged. Cache publication requires an atomic no-replace rename supported by the mounted filesystem; uncertainty or unsupported clone/publication falls back without seeding. Filesystems without clone support and repositories with unsafe checkout conditions use ordinary Git worktrees. Turning the setting off or restarting does not prevent existing worktrees from being listed or removed.

**Comment skip confidence** defaults to 0.95. With an external decision model selected, LAZERS skips an Architect wake when the model scores the entire comment batch as informational at or above this cutoff. Leave the field blank to disable classification. Formal change requests, unresolved threads, incomplete comment text, and model failures take the usual Architect route. Ask the Architect to review recent comment decisions and recommend a range after several PRs land.

Run `/lz-setup` in a project session or choose **Set up LAZERS for this project** from the command palette. Either opens an Architect session for the current project's setup. Run it again whenever you need to revise the project's checks.

**Experimental setup card.** Enable **OpenCode → Settings → Experimental → MCP Apps** and add `"setupMcpApp": true` to the existing LAZERS plugin entry's `options`. This preview requires Bun on the OpenCode service machine. Architect can show one setup choice, its proposed settings and recorded proof activity inline. Answer in OpenCode's native question form. Refresh to read current status. During a visible proof, the card can keep refreshing for up to two minutes. Profile changes still go through the Architect or the Settings editor.

In **Projects**, open a project's **Verification** group and edit **Profile JSON** to set the Fallow analysis budget. Set `"fallowTimeoutMs": 1800000` for 30 minutes or `"fallowTimeoutMs": null` to run until completion or cancellation. Leave the field out to use the default for each Fallow operation. This budget includes WebAssembly startup.

In the same profile, set `"installTimeoutMs": 1800000` to give each dependency install 30 minutes. Omit it or set it to `null` to let installs run until completion or cancellation. Task and plan checks can set their own inactivity or hard limits.

Verification commands run from the project checkout under non-interactive `/bin/sh`. Keep the package manager in `toolchains` so LAZERS can identify its lockfile and dependencies. Declare `volta` or `mise` alongside it, then specify the launcher in `install` and the relevant checks. For example, use `volta run yarn install --immutable` or `mise exec -- yarn install --immutable` in a modern Yarn project. Use `mise run` for a named mise task.

List `VOLTA_HOME`, `MISE_DATA_DIR`, or `NVM_DIR` in `env` when checks need the corresponding manager's installed tools. For nvm, source the installed `nvm.sh` and run `nvm use` in the same command as the package manager. For a Python virtual environment, create it during install and call the checkout-relative interpreter in checks.

While an Architect is proving a profile, open another session in the same project and ask it to call `lz-project-profile` in `show` mode. `runningProofs` reports the current step, its start time, and the latest complete output line when the command has produced one. Stop the setup turn to cancel its command and clean up the temporary worktree. If the test suite is long, pass a small test file in `proofTargets` during setup. The saved verification command still runs the full suite.

Under **Projects → Decision model**, choose a decision model from OpenCode’s enabled provider catalog or **Architect decides**. The selected model provides planning advice and advisory task and handoff review. OpenCode sends the relevant request or review text to that provider. With **Architect decides**, the Architect handles planning and review. Existing Local D1 selections resolve to **Architect decides** until you choose a model.

For a newly routed native worker or integration Auditor turn, the role tool first returns the mechanical check results and asks for the agent’s self-evaluation packet. The configured decision model reviews that packet. **Architect decides** records the authored packet for handoff without an external decision request. The LAZERS plugin option `completionFailureLimits` accepts a positive integer per native agent ID, for example `{"implementor": 5, "auditor": 3}`. The default is five. Each new route freezes its limit. One actionable check failure or one Jev request for revision spends one failure. At the limit a mechanical failure requires an Architect decision, while a Jev revision accepts the authored packet with concerns.

Agents can use `lz-decide` from Code Mode for typed judgments over a short excerpt or a set of facts. Batch independent questions over the same facts in one call. Use the returned probabilities to decide when to check the source or ask for clarification.

### Local inference

Local inference starts off. Turn on **Run local models on this device** to use local features, then select the ones you need:

- **Dictation** for microphone input.
- **Read aloud** for local speech output.

The section header shows the model's current state. The Omni download uses about 1.6 GB. Both audio features share this model and its cache.

**Keep model loaded** sets how long an idle model stays in GPU memory: **Always**, **1 minute**, **5 minutes**, or **15 minutes**. Turn off local inference to stop local work and release GPU memory. Downloaded models stay on disk until you remove them.

**Voice** chooses the Read aloud voice. **Preview** speaks one sentence in the selected voice.

### Speaker pill

With **Read aloud** on, one speaker pill sits in the composer lane with the dictation pill. Click it to hear the last completed response, or to stop speech that is playing. Shift-click it, or press `ctrl+shift+alt+s`, to turn automatic read aloud on or off. The pill's accessible name states the current setting.

| State               | Pill                             |
| ------------------- | -------------------------------- |
| Idle, automatic off | Speaker                          |
| Idle, automatic on  | Speaker with green waveform bars |
| Preparing           | Spinner                          |
| Speaking            | Stop square                      |

The pill stays visible before the first response so you can turn automatic read aloud on.

**Remove** beside **Downloaded models** clears the local model cache. The next local request downloads the files again.

### Delegated-agent capacity

A project's **Limit** in **Settings → Projects** is the most delegated agents it runs at once, shared by all of its checkouts and worktrees. It counts runtime-dispatched Implementors and Auditors and native OpenCode subagents such as research and review helpers started from LAZERS sessions; an Architect session is not counted, except that an Architect takeover keeps the task's one slot. With no limit set, nothing waits for capacity. Work beyond the limit stays queued and refills by task priority and dependency eligibility. A changed limit applies on the next scheduler pass and never interrupts active work. A paused project starts nothing new, so it takes no slot. `lz-inspect-plan` includes the current limit, active and waiting counts, and task-specific wait reasons.

For example, in an admitted, unpaused plan with no other blockers, setting the project's **Limit** to 1 lets Task A occupy the slot while otherwise eligible Task B stays **Queued** in **Tasks**. Select B and expand **Identifiers** to copy its **Plan** and **Task** IDs. In the Architect session, use the compact `lz-inspect-plan` view with `planID` and find B by `taskID`: its `reason` reports “Waiting for delegated-agent capacity (1 of 1 slots in use).” This capacity-only reason is not shown in the Tasks inspector. When A releases the slot, a later scheduler pass can admit B if it is still eligible.

Task creation and queueing remain available at the limit. Idle task workers and workers waiting for a question or permission release their slots without losing their assignments. A resumed worker acquires a slot before its next primary model request. Running background work keeps its slot.

### Provider usage in the session header

**Show usage ring** shows or hides the session-header ring. Choose **OpenRouter** or **OpenCode Go** as the provider. The page shows only that provider's setting: the **Weekly budget** for OpenRouter, or the **Monthly** or **Rolling 5-hour** allowance for Go.

The ring reads provider usage. It does not enforce a budget or change model routing. It is neutral under budget, amber from 80 %, and red at or over budget. The OpenRouter weekly budget sets the display scale only. OpenRouter counts the configured key's credit and BYOK spend from when LAZERS first saw it that week, not account-wide spending. Until there is a reading the ring is dashed and shows no amount.
