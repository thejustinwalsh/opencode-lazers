# Dashboard shell proof — 2026-11-30

Task: LZ-325 (`9a4813b3-b24d-4b2a-9890-1f89dee389c2`).
Plan: `0a31eb77-4ea1-498f-9b18-4bcc5263a87c`.

## Regular Desktop observation

The user reported these observations through the native question form:

- Dashboard opens **LAZERS Dashboard** with the sample-data label, Radar Flow and Tasks panes.
- Selecting **Review the layout** changes the selected row and opens its matching detail.
- Keyboard Right changes the main splitter from 55 to 60.
- Escape closes the modal and returns focus to Dashboard.
- Reopening succeeds.

This is user-reported native evidence, not an automated Desktop probe. No screenshot was supplied.
Native pointer dragging remains **unchecked**. Narrow-layout geometry was measured in Chrome by
the Auditor, not in regular Desktop.

## Source and automated evidence

The task review repaired mounted interaction coverage, narrow layout and the reusable split
boundary through `983b07f545deee7cde6ba03c5a2b02bb176ab5bf`. Composition
`11c3e4eddb4188f270d901941ad823f2b4354541` passed `bun run verify`, all 45 declared
behavior tests and `bun run build:gui`.

The concurrent plan review found and fixed right-to-left splitter geometry and arrow handling
in `8c80adde5511ef6aa6c1a278aa19aa5929541c54`, integrated as
`1eee84c2184b59f8802f361fc436b7bb7c4a8080`. Its report records passing quality checks,
46 behavior tests and GUI build. The regular Desktop observations above do not separately
establish native right-to-left behavior.

Both reviews and the integration are recorded in runtime. The Desktop observation supplements
their earlier statements that native proof was pending; it does not turn unchecked interactions
into passing checks.

## Activation boundary

The configured local GUI artifact is
`/Users/tjw/Documents/ChatGPT/opencode-lazers/dist/gui-experimental.cjs`.
OpenCode watches its bundle revision and updates the plugin without a full-window reload.
Serving the checked bytes is distinct from observing their successful rendering.

No separate Desktop profile or full-window reload was used by this stream. Global backend
aggregation and live feature controls remain outside this preview task.
