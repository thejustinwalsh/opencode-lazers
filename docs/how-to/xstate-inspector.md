# Inspecting LAZERS state machines

In native OpenCode, open **Settings → LAZERS Developer**, enable **Developer mode**, then
select **Open Inspector**. LAZERS starts its own inspection endpoint and discovers the XState
machine definitions and observable persisted instances in the service's active projects. There
is no task or relay configuration required. Developer mode is a saved service-wide preference;
disabling it closes the endpoint and stops its database observation.

The browser renders each machine locally with the host’s Graphviz `dot` command. Install Graphviz with `brew install graphviz` on macOS or your operating system’s package manager. Graphs require no Stately account or internet connection. Select any machine, then a persisted instance to highlight its current state, outgoing edges and most recent recorded transition. The timeline follows committed transitions while the inspector is open. The All edges control shows the complete definition.

The browser's discovery catalog distinguishes machine definitions from persisted instances.
LAZERS uses pure XState transitions over durable SQL state, so these instances are read-only
observations of the real state machines, not a second runtime executing the machines. The
catalog includes definitions that have no current instance. State-bearing tables without an
authoritative event journal are shown from their current persisted state; event names are not
invented for them. No authored prompts, check output, or credentials are sent to the local viewer.

The inspection endpoint binds to loopback by default and advertises a private URL. In a
proxied development environment, `LAZERS_DEVELOPER_PORT` and `LAZERS_DEVELOPER_URL` can supply
the listener port and externally accessible HTTPS origin. The viewer uses that same origin
for its WebSocket. The URL changes whenever the endpoint restarts.

## Task-specific command-line inspection

For headless debugging, the existing standalone helper can still inspect one routed task.
Start the optional relay in a repository checkout with:

```sh
portless run --name lazers-stately -- bun scripts/xstate-inspector-server.ts
```

Open the **Visualiser bridge** URL, then use the **Watch a task** command printed by the relay.
The bridge replays a bounded history for viewers that connect after the watcher.

The default database is the same `taskDatabasePath()` used by the plugin: `$XDG_DATA_HOME` when
set, otherwise `$HOME/.local/share`, followed by `opencode/plugins/lazers/tasks.sqlite`. Pass
`--db` when inspecting a service with an explicit `dataDirectory`.

The bridge embeds Stately’s visualizer and uses a same-origin WebSocket. For a single snapshot without a relay, run `bun scripts/xstate-inspect-task.ts --task PROJ-20 --once`. The watcher sends machine definitions, IDs, event names and counters to the visualizer. Its payload excludes authored packets, prompts and check output.

The watcher reconstructs the machines from the latest durable rows when it starts. It creates
these actors from the runtime definitions:

- `lazers-routed-completion` for the per-route completion loop;
- `lazers-task-phase` for the durable task phase; and
- `lazers-integration-review` for the landing/integration review lifecycle, with a separate
  `lazers-routed-completion` actor for an integration review's completion loop.

It also exposes a legacy completion row without pretending it is a routed state. A task that exists
before its first result is valid: the watcher starts with no completion actor and adds actors when
the runtime writes them. Stop and restart it while a task is checking, awaiting its
self-evaluation packet or awaiting Jev. The first snapshot after restart shows the persisted state
and failure count.

Each routed completion event and its resulting state are recorded in the same transaction. The watcher reads these pairs in commit order, up to 500 at a time. The enclosing task and review lifecycle panels show the latest durable states. Restarting the watcher opens at the current state and follows subsequent events.

```mermaid
stateDiagram-v2
    [*] --> awaiting_work
    awaiting_work --> checking: submit work
    checking --> awaiting_work: correct or repeat check
    checking --> failed: mechanical failure at limit
    checking --> awaiting_packet: checks pass
    awaiting_packet --> judging: submit packet
    awaiting_packet --> awaiting_work: work edited
    judging --> awaiting_work: work edited
    judging --> awaiting_packet: refine packet or retry interrupted judgment
    judging --> passed: accepted or refinement limit reached
    passed --> [*]
    failed --> [*]
```
