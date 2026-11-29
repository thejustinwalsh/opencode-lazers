# LZ-301 integration

## Reviewed result

Accepted runtime artifact: `57a6da5e175c6557a00609f6f2c2c1e470a6705c`.
Reviewed composition: `432728451ae38802b90ceb02fbd34c5b7d41e6a1`.
Main integration: `01e416884fb1decda1ea4128c10bc63017fee9cf`.

The shared SQL/host window filling, frame anchors and GUI opening ownership
corrections passed independent review. Task and combined runtime checks passed.
The composition includes the integrated symbol producer, Changes reading UI and
Radar consumers; it merged without conflict into main, preserving the separate
retained-dependent-task runner fix.

## Composition verification

- Frozen dependency installation passed without dependency changes.
- `bun run verify` passed; lint warnings remained, with no errors.
- Targeted stream, cursor, Tasks, Radar, Models, Trajectory and Changes reading
  suites passed: 368 tests, 4,377 assertions across 68 files.
- GUI build and bundle evaluation passed: 1,208 modules.
- Server build and `git diff --check` passed.
- The runner committed only mechanical Markdown table formatting.

These checks ran on the composition, not the later main merge. The intervening
main change touches runner dispatch and its retained-repair test, disjoint from
the stream correction. No repeated broad suite was required for that merge.

## Regular Desktop observation, 2026-11-29

The driver exercised Tasks in the regular OpenCode Desktop session while LZ-296
and LZ-303 were running. Main was `258cddaac`; no isolated profile was opened.

- Changed Open to All: the header reported 154 tasks.
- Scrolled forward four pages, reversed four pages, then returned to the head.
  Historical rows remained populated; the head again showed both running tasks
  and the queued tasks with their existing blocker references.
- Expanded LZ-290: LZ-285, LZ-286, LZ-289 and LZ-297 appeared as dependency
  context. Collapsing restored the flat rows.
- Collapsed task details to enlarge the list viewport, then restored the Open
  filter. The live count subsequently changed from ten to nine when LZ-303
  completed its worker turn and entered verification.

This checks those interactions visually, not every cursor boundary. Pixel-level
anchor continuity during resizing, the complete tail traversal and the other
panel recovery cases in [implementation.md](implementation.md) still need their
release walkthrough.
