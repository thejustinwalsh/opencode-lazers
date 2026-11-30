# LZ-313: truthful idle coverage

## Cause and repair

The old `axis.ts` treated the distance between event timestamps as inactivity. A
ten-minute operation with only its start/end recorded became a “10m idle” break.
The panel then converted compressed scroll percentages back to Unix time with a
linear ratio, so acquisition could follow a different time from the displayed one.
Changing selected attempts also reset zoom.

```text
native message page
  idle ── immediately following retained message
       bounded session-idle proof (Unix end + named basis)
                         │
all four windows loaded/current/exhausted?
  timeline + attempts + checks + selected transcript
                         │ yes
subtract tools / model / shell / checks / other-session unknown ranges
reject recording gaps, compaction and undatable effects
                         │
explicit idle spans ── shared monotonic axis ⇄ real-time viewport
                         │
             ruler / rails / files / tool hits / zoom / scrolling
```

`trajectory-host.ts` adds proof only for adjacent messages in the **same native
page**. It does not skip hidden messages or fetch another page to manufacture a
boundary. The pinned `@opencode/schema` 2.4.2 `session-message.d.ts` documents the
native idle marker as the end of a session turn, not task acceptance.

`idle-coverage.ts` combines that proof with complete cross-track coverage and
excludes active or unknown operation intervals. A loaded transcript page alone
cannot rule out a shell/model operation starting on an earlier, unloaded page.
The existing call merger supplies tool intervals; its native/progress aliases do
not create competing operation owners.

`axis.ts` now accepts explicit spans rather than timestamp points. Its forward
and inverse lookups use the same bounded piece table and binary search. Touching
spans are not merged across an activity point. `axis-viewport.ts` updates the
existing viewport and acquisition range together: preserve a visible selected
Unix time, otherwise the viewport centre; clamp at the existing scroll bounds.
No history cache, acquisition loop, workflow machine or resource owner was added.

The old point-gap inference and selection zoom reset were removed. Cancelled
LZ-231 history, user settings, retained work and native authority were not changed.

## Behavior measurements

| Probe                                                                  | Before                                                               | After                                                                  |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Ten-minute operation, sparse endpoints                                 | “10m idle”, spanning the whole axis                                  | No idle break; real duration remains ten minutes                       |
| Native idle from +30s to +9m, complete non-overlapping tracks          | Inferred from points without coverage                                | Explicit “8m30s idle”; less than 20% of the fitted width               |
| Tool/model/check overlaps native idle                                  | Could compress their interior                                        | Activity excludes the overlap; missing/reversed endpoints stay unknown |
| Missing native neighbor, hidden immediate neighbor, host page boundary | No explicit proof contract                                           | No bridging or invented interval                                       |
| Unloaded/error/reconnecting track, recording gap, compaction           | Acquisition exhaustion could be confused with recording completeness | Unknown, uncompressed                                                  |
| Compressed window acquisition                                          | Linear timestamp fraction                                            | Exact inverse of the rendered axis                                     |
| Frame replaces idle with long model activity                           | No time anchor                                                       | Selected time stays within 1.5 CSS px at feasible zoom                 |

The file-only browser probe bundles the **production panel**, uses the existing
website mock host and stream codec, and supplies transcript rows from the real
producer/parser. It clicks zoom, selects tools, uses Home/End, changes the stream
to long model activity, checks the selected time's screen anchor, restores idle
and fits the timeline. This is not an activated Desktop observation.

| Exact iframe viewport | Body width before/after | Idle bands before/after | Result |
| --------------------- | ----------------------- | ----------------------- | ------ |
| 360 × 900             | 360 / 360               | 1 / 1                   | Pass   |
| 1280 × 900            | 1280 / 1280             | 1 / 1                   | Pass   |

Both intermediate active frames had zero idle bands and retained zoom. Mark hit
targets and labelled zoom controls remained selectable; neither viewport had
page-level horizontal overflow. Screenshots: [360px](viewport-360.png),
[1280px](viewport-1280.png). Chrome's macOS headless window minimum is 500px, so
the probe uses exact-width same-origin iframes rather than misreporting that
minimum as a 360px viewport.

## Commands and observed results

All commands ran in the assigned checkout. No SDK installation, exported
environment variable, home configuration change or host-service mutation was
needed. The browser probe requires the existing system Google Chrome at
`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`. It uses disposable
profiles and file URLs, starts no project server, and removes its temporary
bundle/profiles in `finally`.

- Baseline: `bun -e 'import {buildTimeline} from "./src/trajectory-panel/projection.ts"; const t=1700000000000; const a={id:"a",planID:"p",taskID:"t",number:1,state:"completed",startedAt:t,endedAt:t+600000,timingBasis:"recorded",executions:[]}; const line=buildTimeline({attempts:[a],checks:[]},null,[t,t+600000],true); console.log(JSON.stringify({activeOperationMs:600000,breaks:line.breaks}));'`
  exited 0 and reproduced the false “10m idle” band at left 0%, width 100%.
- `bun check`: three runs, all passed (1,691, 1,696 and 1,698 files as tests were added).
- `bun test --timeout 120000 test/trajectory-idle/coverage.test.ts test/trajectory-panel/axis.test.ts`:
  passed twice, 11 tests each; latest run followed the stricter full-transcript gate
  and obsolete axis-flag removal.
- `bun test --timeout 120000 test/trajectory-idle/interaction.test.ts`:
  initial run had 4 pass / 1 fail. The test incorrectly expected `rulerLabels`
  to add a `left` field to ticks. Corrected it to check its actual contract:
  shared-axis break positions and non-overlapping label extents.
- `bun check && bun test --timeout 120000 test/trajectory-idle/interaction.test.ts test/trajectory-idle/host-pages.test.ts`:
  passed, 6 tests.
- `bun test --timeout 120000 ./test/trajectory-idle/`: passed, 13 tests. This
  includes the child command `bun --conditions=browser test/trajectory-idle/reactivity-probe.ts`,
  which passed, checking the real Solid viewport effect.
- `bun test --timeout 120000 test/trajectory-panel/rows.test.ts test/trajectory-panel/tracks.test.ts test/trajectory-panel/projection.test.ts test/trajectory-panel/axis.test.ts src/streams/sources/trajectory-host.test.ts`:
  passed, 38 tests.
- `bun fmt src/trajectory-panel/ src/streams/sources/trajectory-host.ts src/streams/sources/trajectory-idle.ts test/trajectory-panel/axis.test.ts test/trajectory-idle/ && bun lint --fix src/trajectory-panel/ src/streams/sources/trajectory-host.ts src/streams/sources/trajectory-idle.ts test/trajectory-panel/axis.test.ts test/trajectory-idle/`:
  exited 0. Lint reported two inherited type-only schema-value warnings in
  `projection.ts`; these schemas predate this change.
- `bun fmt src/trajectory-panel/axis.ts src/trajectory-panel/idle-coverage.ts src/trajectory-panel/panel-state.ts test/trajectory-panel/axis.test.ts test/trajectory-idle/coverage.test.ts`:
  passed after the final coverage simplification.
- `git diff --check`: passed.
- `bun test/trajectory-idle/browser-probe.ts`: nine runs total, four passed and
  five failed during probe development; the latest run passed at both exact
  widths after the full-transcript gate. Failures were deterministic test/probe
  assumptions, not intermittent results: one fixture had no sufficiently small
  feature to enable zoom; three anchor assertions at zoom 2 requested an
  impossible position beyond the scroll bound; one assertion measured a hit
  target's left edge as it changed from span to centred point. The revised probe
  uses zoom 16 and measures the actual time position within its track. One
  passing early run measured 500/1280 rather than the requested 360/1280;
  the exact-width iframe corrected that probe limitation. The last two passing
  runs both measured 360/1280. One failed anchor run was invoked as
  `bun check && bun test/trajectory-idle/browser-probe.ts`; its type check passed.

Full declared verification and the durable follow-up audit are runtime-owned;
this report does not claim their results in advance. The saved baseline
`b9b3199a-ec9c-4956-8e59-267726955bc0` was read. Its inherited `PanelView`
complexity finding was retained with the reason recorded in audit history; no
suppression was added.

## Remaining limits

- Native proof is not reconstructed across host page boundaries.
- Compression requires the current stored timeline and selected transcript to
  fit their existing exhausted windows. Large, partly loaded histories remain
  linear; this task does not resurrect the cancelled acquisition architecture.
- An undatable runner effect blocks compression. Such effects display an
  attempt-start point, not their actual execution interval. Many runner-backed
  histories therefore remain linear rather than presenting invented idle.
- Another attempt's native session remains unknown from its start onward when
  only the selected session's transcript is observed. Last-event timestamps are
  not treated as proof that its work stopped.
- A recording gap or compaction conservatively disables idle compression for the
  current projection. No historical telemetry is fabricated to recover coverage.
- Anchors clamp at existing scroll bounds; a time cannot stay at an unreachable
  screen coordinate. System Chrome mock-host probes do not certify regular
  Desktop activation, which remains Architect-owned.
