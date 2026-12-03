# Inspecting a routed task

LAZERS exposes an opt-in developer inspector for one durable task. It reads the task's routed
completion, task-phase and integration-review rows and sends only IDs, states, machine snapshots,
failure counters and transition types to Stately. Authored packets, check output, prompts and
credentials stay out of the inspector stream.

Install dependencies, then start the relay in one terminal.

```sh
portless run --name lazers-stately -- bun scripts/xstate-inspector-server.ts
```

Run the task watcher in another terminal. Use the exact task ID shown in Tasks.

```sh
bun scripts/xstate-inspect-task.ts \
  --task PROJ-20 \
  --relay-url ws://localhost:<port-printed-by-relay>
```

The default database is the same `taskDatabasePath()` used by the plugin: `$XDG_DATA_HOME` when
set, otherwise `$HOME/.local/share`, followed by `opencode/plugins/lazers/tasks.sqlite`. Pass
`--db` when inspecting a service with an explicit `dataDirectory`.

The relay opens no browser window. Open the **Visualiser bridge** URL printed by the relay. It
embeds the actual Stately visualiser at `https://stately.ai/inspect`. The installed bridge's
browser transport is the local `ws://localhost:<port>` URL it prints; this is the URL passed to
`--relay-url` when the browser is on the same machine. Portless also forwards the relay as the
printed `wss://<name>.localhost` URL, which is useful for a remote watcher. Use the printed URL,
not a guessed port. Live mode requires that explicit URL; it does not guess `8080` because Portless
allocates the service port. For a one-shot, sanitized durable snapshot that does not start a relay,
omit `--relay-url` and add `--once`.

The relay is a project-owned listening process, so the Portless command above gives it a stable
HTTPS `.localhost` address. OpenCode Desktop itself remains outside that convention.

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

Transition events come only from ordered `runner_transitions` rows. They are read in batches of 500
and the initial cursor is captured before the first snapshot, so a write during startup remains
visible on the first poll. The inspector cannot show an intermediate in-memory transition that the
runtime did not persist; the durable snapshot is authoritative in that case.

The inspected machine has these states.

```text
awaiting_work -> checking -> awaiting_packet -> judging -> passed
       ^             |              |             |          |
       |             +--------------+             +----------+
       +---------------- work edit / retry ------------------+
checking -- fifth failure --> failed
judging  -- fifth revision -> passed with concerns
```
