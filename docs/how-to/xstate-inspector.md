# Inspecting a routed task

LAZERS exposes an opt-in developer inspector for the routed completion machine. It reads the
durable task row and sends only the task, attempt, session, native input, machine state, failure
count and transition type to Stately. Authored packets, check output, prompts and credentials stay
out of the inspector stream.

Install dependencies, then start the relay in one terminal.

```sh
portless run --name lazers-stately -- bun scripts/xstate-inspector-server.ts
```

Run the task watcher in another terminal. Use the exact task ID shown in Tasks.

```sh
bun scripts/xstate-inspect-task.ts \
  --db "$HOME/.local/share/opencode/plugins/lazers/tasks.sqlite" \
  --task PROJ-20
```

The relay opens no browser window. Open the **Visualiser bridge** URL printed by the relay. It
embeds the actual Stately visualiser at `https://stately.ai/inspect`. The watcher connects to the
printed local WebSocket URL, for example `--relay-url ws://localhost:4781`. For a one-shot,
sanitized durable snapshot that does not start a relay, add `--once`.

The relay is a project-owned listening process, so the Portless command above gives it a stable
HTTPS `.localhost` address. OpenCode Desktop itself remains outside that convention.

The watcher reconstructs the machine from the latest durable row when it starts. Stop and restart it
while a task is checking, awaiting its self-evaluation packet or awaiting Jev. The first snapshot
after restart shows the persisted state and failure count. Subsequent events show the live sequence.

The inspected machine has these states.

```text
awaiting_work -> checking -> awaiting_packet -> judging -> passed
       ^             |              |             |          |
       |             +--------------+             +----------+
       +---------------- work edit / retry ------------------+
checking -- fifth failure --> failed
judging  -- fifth revision -> passed with concerns
```
