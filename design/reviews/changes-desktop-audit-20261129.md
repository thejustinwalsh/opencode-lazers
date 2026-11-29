# Changes: Desktop reproduction and source audit handoff

Date: 2026-11-29, America/Detroit. Operator: Codex through Computer Use.

## Environment

Regular OpenCode Desktop, existing `LZ · 0.3.0 required integration review and safe upgrades` session. One user-requested window reload completed before this audit. Architect subsequently restaged its checked LZ-293 composition in the existing plugin location. Main was `015b81f0999ff40df0d4b792d3fd313f31058a46`; the active bundle is Architect's composition, not a claimed main-only build. No bundle replacement, service reload, or second window reload occurred during these probes.

Architect retains the activation window for its native inheritance probe. Do not replace that candidate while investigating Changes.

## Observed failures

### C1 — loading renders blank numbered diff content

1. In Tasks, select LZ-292 and open Changes.
2. Inspect Live comparison while file bodies arrive.
3. Headers appeared for `database-schema.ts`, `contract.ts`, `overview-store.ts`, and `summary.ts`. Both diff columns showed line numbers 3–9 and `2 unmodified lines`, but no source text.
4. Later, actual source appeared: `database-schema.ts` lines 303–309 with `302 unmodified lines`, and `contract.ts` at its actual range.

The temporary UI represents unloaded content as real numbered source. It does not communicate progressive file loading clearly. Inline Computer Use screenshots captured the blank content and subsequent populated source. No screenshot files were saved; do not cite nonexistent image artifacts.

Source confirmed: `placeholderDiff(path, rows)` in `src/code-review/ui/session.ts` constructs newline-only `additionLines` and `deletionLines`, with `PLACEHOLDER_HIDDEN = 2`, and `placeholderItem()` installs that metadata before text loading. This explains the synthetic numbered rows. It does not establish why any particular file remains unloaded.

### C2 — file navigation does not reliably reach the selected file

LZ-292 Live, 10 files: expand the file list and select visible `design/settings-agents/consumer-contract.md`. The entry highlighted while the viewport still showed the first `database-schema.ts` diff. Next-change activation also did not visibly advance in that observation.

LZ-306 Attempt / Newest retained attempt, 186 files: select visible `src/storage.ts` in the expanded list. The viewport still showed `src/runner/retained-repair-preparation.ts`. Audit selection, loading, item measurement, and scroll execution together before assigning a cause.

Source confirmed: `jumpTo(path)` in `src/code-review/ui/panel.tsx` invokes `void s.ensure(path)` and immediately `h.scrollTo(...)`. In contrast, `applyReviewTarget()` in `ui/loading/navigation.ts` awaits `loadNavigation()` before applying the location. This ordering difference is an investigation anchor, not proof that awaiting alone fixes navigation.

### C3 — scope and source information overflows and obscures the comparison

LZ-292 exposed `Source comparison (attempt or plan)` with `target unavailable · target range unavailable · source attempt unavailable · source artifact 757de82`. The text clipped horizontally even in the wide right pane. The visible state does not explain what the reader is actually reviewing concisely.

LZ-306 Plan showed `No native plan target is available` while still displaying a 216-file diff. Attempt showed 186 files; Task showed 199 files. Establish the intended revision identities and fallback behavior before calling those counts incorrect. The UI currently makes that distinction difficult to inspect.

## Scroll controls and limits of this reproduction

- LZ-292: right-pane downward scrolling did not visibly advance during the initial navigation sequence. Reproduce again with loaded versus loading bodies and explicit scroll-container identity.
- LZ-306 Attempt: down three pages, down eight, then up three worked. A further up-three operation also worked. General forward/reverse scrolling is therefore not universally broken.
- LZ-306 Task: from approximately line 150 in the first file, opening and closing the file list retained approximately line 146. This did **not** reproduce a reset to line 1. Earlier resets happened during mixed navigation/mode changes and are not a confirmed standalone toggle defect.
- Two early scroll inputs targeted the chat rather than Changes. Exclude them from product failures.
- An offscreen accessibility file click did not target the intended visible row. Exclude it from confirmed file-navigation failures.
- Accessibility snapshots sometimes contained placeholder rows while the accompanying screenshot already contained source. Do not infer a persistent blank solely from that snapshot.

## Full audit required before implementation acceptance

Additional source-confirmed loading behavior:

- `ReviewSession.load()` publishes inventory pages as placeholders, then sets `complete` only after all head inventories and base lookups finish. `updateReadingNeighborhood()` immediately returns when `complete` is false. `ensure()` also waits for `inventorySettled` when incomplete. Thus paginated inventory publication is not progressive source-body loading: visible bodies wait for the entire inventory phase.
- `readFileProjection()` awaits `loadFileTexts()`, `readAnalysis()`, `matchAnalysis()` and `loadFileSections()` before `publishReadyFile()`. Available source text is not published independently of semantic analysis. The blank loading representation persists across those additional stages.
- `updateReadingNeighborhood()` aborts loads outside the current neighborhood, deletes their pending entry and returns their view to `waiting`. Audit its interaction with explicit `ensure()` navigation: an offscreen requested file is not separately pinned by this function.
- `ReviewCodeView` captures and restores a file/pixel anchor around item list replacement, item updates and highlighter-pool replacement. `captureReadingAnchor()` uses the file's top plus a pixel offset; it does not preserve a source line when the placeholder's geometry changes. Test that transition directly rather than claiming the existing anchor tests prove it.
- `navigateWithinFile()` in `reading/change-navigation.ts` uses `state.regions.find()` for both directions. For backward movement it chooses the first earlier region, rather than the nearest earlier region in an ascending region list. Verify ordering at the producer and cover multiple earlier regions; the current `change-navigation.test.ts` exercises bounded cross-file traversal, not this case.

Baseline check: `bun test --timeout 120000 src/code-review/ui/session.test.ts src/code-review/ui/reading/anchor.test.ts src/code-review/ui/reading/change-navigation.test.ts src/code-review/ui/loading/navigation.test.ts` passed 27 tests / 102 assertions. The passing test named `defers near reads until every side of the paged inventory is known` explicitly encodes the non-progressive source loading behavior. Passing this suite does not establish Desktop scrolling or progressive rendering correctness.

Trace the existing paths end to end, including `ReviewSession` inventory paging, `near()`, `ensure()` and file replacement; `ReviewCodeView` item updates, measurement, worker-pool replacement and cleanup; `captureReadingAnchor()` / `restoreReadingAnchor()`; `topPathOf()`, `onRendered()`, `jumpTo()` and traversal; comparison/task switches and cancellation; source/semantic loading failures and retries. Inspect the Pierre fork's actual scroll and update semantics rather than guessing from the adapter.

Exercise cold and warm loading, rapid forward/reverse scrolling across file boundaries, file jumps before and after bodies load, next/previous change, unchanged-region expansion, comparison switches, tab remount, selection details, narrow layout, and disposal while requests are in flight. Tests must check rendered content and retained reading position, not merely that a callback fired. Reuse existing coverage and add regressions for demonstrated defects. Confirm repaired behavior in the regular Desktop after integration.

This report records reproduction, not a completed source audit or a repair. No review was marked complete and no source edits were made by these UI probes. The Tasks filter was restored to Open after temporarily including Integrated to inspect LZ-306.

## Operator coordination

Answered Architect's existing native question with `Allow fresh fixture cases`: preserve accepted A/B fixture tasks and commits; use small new cases in the same owned fixture projects for fresh-dispatch inheritance. The question visibly cleared and Architect resumed. Changes planning must reuse existing work and coordinate LZ-293; do not create duplicate owners or replace its active bundle during the reserved probe.
