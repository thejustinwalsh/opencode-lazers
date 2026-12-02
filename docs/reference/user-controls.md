# User controls

Use these controls in the published v0.1.0 release.

## Architect

Select **Architect** from OpenCode Desktop's agent list. Describe the feature or change you want. Architect plans the work and requests runtime dispatch when the plan has enough detail.

OpenCode permissions still control native tools and file access. Answer any permission prompt that OpenCode shows.

## Tasks

Open **Tasks** from the session panel menu, or run `/lz-tasks`. Choose **This session** or **Project tasks**. Search tasks and filter by task state: **Open**, **Queued**, **Running**, **Blocked / waiting**, **Paused**, **Completed**, **Failed / exhausted**, **Cancelled**, or **All**. The header counts the tasks in the current filter.

The list is flat and ordered by priority; a task's priority number is in its details. Use the chevron to expand a task's dependencies in place. The glyph at the end of a row is its state: an outlined check is accepted, and the filled green check is integrated. **All** lists open work first, then accepted, integrated, failed and cancelled tasks.

Select a task to review its objective, done-when checklist, dependencies, worker activity, checks, and result below the divider. Changing the filter keeps the selection. The panel offers **Start** only when a plan can start under the runtime's rules.

## Radar and Trajectory

Open **Radar** from the session panel menu, or run `/lz-radar`, to watch live session activity. **Monitor** lists each session's role, task, model and effort, state and current tool calls, with workers indented under their Architect. **Map** draws the same sessions as a tree from you to the Architect to its workers. **Flow** shows where the work is going right now: sessions on the left, the models, files and tools they are calling on the right, with a live feed and per-model usage below; select a session or a destination to dim everything else and filter the feed. The task lifecycle diagram is in the ⋯ menu. Choose **This session**, **Project**, or **Project · all sessions**. Select a session, call or event to open its details below the divider, then open its worker, task or trajectory. The connection reads **Live**, **Reconnecting** or **Offline**. Idle sessions are hidden by default; the summary line says how many (`N idle hidden`) and shows them on request, and ⋯ has **Show idle sessions**.

Open **Trajectory** from the session panel menu, or run `/lz-trajectory`, to inspect a task's attempts, tool calls, file activity and checks on one timeline. Long idle stretches are compressed into labelled breaks; hatched marks are recording gaps. Select a mark to see its command, timing and result. **Open task** shows the task in Tasks. Task links in other LAZERS panels can open the matching trajectory.

## Agents

Open **Agents** from the session panel menu, or run `/lz-agents`. The `/lz-models` shortcut also opens Agents.

**Compare** plots models by cost and tokens per accepted task from your runs, or by public benchmark and list price under **Benchmark**. Prices come from OpenRouter, OpenCode and models.dev in that order; models.dev needs no key. Public coding scores come from Epoch AI (no key). OpenRouter supplies the Artificial Analysis Engineering Index when connected. The chart names the selected score. Epoch AI data is credited as "Epoch AI · CC BY 4.0" with its snapshot date wherever it is shown. Beside each score, "Public benchmark" in the selected model's details lists the benchmark rows and how many benchmark rows matched a catalog model; the names that did not match are one level down. Filter by persona or task kind. Select a model to see its price, results and an **Assign to** button; the estimate basis, runs and the chart's data table are in the disclosures below. A model catalog or price lookup does not start inference.

The **Benchmark** view shows models matched to published scores. LAZERS checks for newer scores daily when model evidence is used. Select **Refresh benchmarks** to check immediately, update prices, and rebuild the comparison. An empty OpenRouter response keeps any previously downloaded scores.

**Assignments** lists the models LAZERS runs: **Architect**, **Implementor** (with its **UI**, **Systems** and **Small task / refactoring** kinds indented beneath it) **Auditor** and **Planning agents** (one route shared by the five hidden, read-only planning agents; unset, they use the Implementor's model). Select a row to change its model, effort and whether the choice applies to all projects or this project; a kind can also apply to one task. The word at the right of a row says whose model it is: `project`, `shared`, `OpenCode` (the agent's own OpenCode setting) or `default`. An agent route applies when LAZERS starts or continues an Architect session and to every Implementor and Auditor run, and takes effect on the next session without a restart; a model you pick yourself in the composer for a session you start still applies to that session. A kind with no route of its own uses the Implementor's model. New workers use the saved route; running workers keep theirs.

In a project session, select an agent in **Agents → Assignments**, then choose **Edit instructions**. Add your text under **Project supplement** and select **Save**. Expand **Prompt layers** to see the combined saved instructions. The supplement applies to that agent's next turn in the project and its managed worktrees.

## Automata

Open **Automata** from the session panel menu, or run `/lz-automata`, to run a prompt on a schedule. **New Automata** takes a name, a prompt, a model and effort (or the agent's own), a schedule with its time zone, and where each run works: this project, another folder, or a new folder each run. **Writes artifacts** runs the Automata agent, which keeps named artifacts with every revision; **Starts an Architect** starts an Architect session, whose plans and tasks are linked to the run. A task reference associates new artifacts with that task. The next two occurrences are shown before you save.

Select an Automata to see its next occurrence, artifacts and runs. Open a run for its report, its session, and the tasks, plans and artifacts it produced. **Run now**, **Stop**, **Pause**, **Resume**, **Edit** and **Archive** are in the details bar. **Stop** ends the run's own session, subagents and commands and nothing else in the checkout. A scheduled artifact run decides for itself and reports its assumptions; a run that waits for a permission or an answer reads **Needs you** and opens its session; a failed or interrupted run offers **Run again**. A failure never pauses the schedule.

On local Desktop connections, an artifact's **Open in** menu reveals its selected saved revision, opens it in an installed editor, opens its folder in a supported terminal, or copies its path. LAZERS creates a separate copy in its storage and preserves edits to that copy. Remote artifacts are labeled and downloaded instead; web clients also download.

Runs need OpenCode to be running. Occurrences missed while it was not become one late run for the newest of them. An occurrence that comes due while the previous run is still working is recorded as **Skipped**. A paused Automata does not catch up when you resume it. A time that daylight saving skips runs once, moved past the gap; one it repeats runs once, the first time. After OpenCode starts, an overdue Automata runs when the first project loads; a headless server with no client does that on its first request.

An artifact run works in its new folder; an Architect works in the project and gets the folder as scratch space. The folder is removed after the run, once its files are saved as artifacts and the plans and tasks the run produced are finished; until then the run says what it waits for, lists unsaved files on request, and offers **Delete folder**. The run's session moves to the project before its folder is removed. Open an artifact to read it, show an image, or use **Open in** or **Download** for its saved revision.

## Details pane

Tasks, Trajectory, Agents and Radar show the selected item in a pane at the bottom of the panel: it starts collapsed to one header line with the item and its actions. Choosing an item, the chevron, a double-click on that line, or dragging its top edge opens it at the height you last expanded it to; the header stays pinned while only the body scrolls.

## Loading and connection

Every panel shows a placeholder of its layout while it first loads, and offers **Retry** if that takes longer than ten seconds. If the service reconnects, the panel keeps what it last showed, dimmed, under a banner with the time of the last update and **Retry**.

## Settings

Open **Settings → LAZERS** in OpenCode Desktop. Architect, tasks and the panels work without local inference; everything on the page is optional.

Run `/lz-setup` in a project session or choose **Set up LAZERS for this project** from the command palette. Either opens an Architect session for the current project's setup. Run it again whenever you need to revise the project's checks.

In **Projects**, open a project's **Verification** group and edit **Profile JSON** to set the Fallow analysis budget. Set `"fallowTimeoutMs": 1800000` for 30 minutes or `"fallowTimeoutMs": null` to run until completion or cancellation. Leave the field out to use the default for each Fallow operation. This budget includes WebAssembly startup.

In the same profile, set `"installTimeoutMs": 1800000` to give each dependency install 30 minutes. Omit it or set it to `null` to let installs run until completion or cancellation. Task and plan checks can set their own inactivity or hard limits.

Under **Projects → Decision model**, choose a decision model from OpenCode’s enabled provider catalog or **Architect decides**. The selected model provides planning advice and advisory task and handoff review. OpenCode sends the relevant request or review text to that provider. With **Architect decides**, the Architect handles planning and review. Existing Local D1 selections resolve to **Architect decides** until you choose a model.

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

A project's **Limit** in **Settings → Projects** is the most delegated agents it runs at once, shared by all of its checkouts and worktrees. It counts runtime-dispatched Implementors and Auditors and native OpenCode subagents such as research and review helpers started from LAZERS sessions; an Architect session is not counted, except that an Architect takeover keeps the task's one slot. With no limit set, nothing waits for capacity. Work beyond the limit stays queued and refills by task priority and dependency eligibility. A changed limit applies on the next scheduler pass and never interrupts active work. A paused project starts nothing new, so it takes no slot. Tasks shows capacity waits, and `lz-inspect-plan` includes the current limit, active and waiting counts, and task-specific wait reasons.

Task creation and queueing remain available at the limit. Idle task workers and workers waiting for a question or permission release their slots without losing their assignments. A resumed worker acquires a slot before its next primary model request. Running background work keeps its slot.

### Provider usage in the session header

**Show usage ring** shows or hides the session-header ring. Choose **OpenRouter** or **OpenCode Go** as the provider. The page shows only that provider's setting: the **Weekly budget** for OpenRouter, or the **Monthly** or **Rolling 5-hour** allowance for Go.

The ring reads provider usage. It does not enforce a budget or change model routing. It is neutral under budget, amber from 80 %, and red at or over budget. The OpenRouter weekly budget sets the display scale only. OpenRouter counts the configured key's credit and BYOK spend from when LAZERS first saw it that week, not account-wide spending. Until there is a reading the ring is dashed and shows no amount.
