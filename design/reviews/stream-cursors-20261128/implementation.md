# LZ-301 stream windows and recovery

## Corrections

- A keyset read anchored at a row's start previously returned only the forward side when that
  anchor was near the tail. SQL window queries now provide a bounded fill read for rows before the
  anchor; the reader takes only enough from that side to fill the requested window. Existing
  center-anchor behavior and order predicates are unchanged.
- Host-backed start/center reads and short refreshes now use the same opposite-edge top-up after
  their initial pages. Both paths preserve row ordering, exact held-window size when enough rows
  exist, and reversible movement at either boundary.
- Each internal stream exposes the anchor of its current frame, and RPC frames carry it to GUI
  clients. A GUI opening owns its stream ID, sequence, and last applied anchor. Recovery opens a
  successor at that current anchor; frames or failures from retired openings cannot apply or
  trigger another reopen. Concurrent unknown-stream replies therefore converge on one successor.
- Tasks continues to use its shared schedule stream and keyed viewport anchor. No consumer-local
  pagination or movement-lock change was added.

## Deterministic evidence

- `bun test --timeout 120000 src/streams/ test/streams/` — 144 tests passed across 19 files.
- `bun test --timeout 120000 test/observation-panels/ test/task-panel/ src/tasks/virtual-rows.test.ts src/tasks/panel-state.test.ts src/radar/monitor-streams.test.ts src/models/comparison-state.test.ts src/trajectory-panel/` — 80 tests passed.
- `bun run verify` and `git diff --check` passed. Lint reported pre-existing repository warnings;
  the typecheck and both source-read checks passed.
- `bun run build:server` passed. `bun run build:gui` passed its bundle smoke check.
- `lz-fallow-audit` found no introduced findings; 17 existing stream complexity findings remain
  inherited context.

## Regular Desktop observation

Not performed in this worker checkout. Deterministic test evidence is not a Desktop observation.
After integration, the regular Desktop operator should confirm:

1. In the Tasks panel, scroll toward the head from a near-tail window, then reverse toward the tail;
   verify the same visible task stays at the same pixel position through each window move and no
   held rows disappear or duplicate.
2. Resize the Tasks viewport near both the head and tail; verify the held range grows to the new
   fit plus slop without losing its visible task or shrinking at a boundary.
3. Expand a dependency row while it is partly clipped at the viewport top, then cause a live
   refresh that inserts and removes a task before a separate visible task; verify the keyed task
   keeps its pixel offset and the list does not move in an unsolicited direction.
