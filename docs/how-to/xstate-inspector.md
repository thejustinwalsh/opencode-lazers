# Inspecting a routed task

LAZERS exposes an opt-in developer inspector for one durable task. It reads the task's routed
completion, task-phase and integration-review rows and sends only IDs, states, machine snapshots,
failure counters and transition types to Stately. Authored packets, check output, prompts and
credentials stay out of the inspector stream.

From an installed LAZERS package, start a relay with `bunx --package opencode-lazers lazers-stately`.

In a development checkout, start the same relay through Portless in one terminal.

```sh
portless run --name lazers-stately -- bun scripts/xstate-inspector-server.ts
```

In native OpenCode, open **Settings → LAZERS Developer**. Enter the task reference or UUID and the
**Watcher WebSocket** printed by the relay, then enable the Stately watcher. Select **Open Inspector**
to view its statechart. Disabling the switch stops monitoring that task. The relay can run on a
different machine when its matching WebSocket and browser URLs are reachable by the server and viewer.

For CLI inspection, open the **Visualiser bridge** then run the **Watch a task** command printed by
the relay. The bridge replays a bounded history for viewers that connect after the watcher.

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
