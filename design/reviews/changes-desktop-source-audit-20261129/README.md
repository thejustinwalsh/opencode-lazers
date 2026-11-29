# Changes: Desktop loading and navigation source audit (LZ-307)

Date: 2026-11-29. Reproduction authority:
[changes-desktop-audit-20261129.md](../changes-desktop-audit-20261129.md) (C1–C3, its
scroll exclusions and its limits). This is an audit. It changes no production source, bundle,
pin, fixture or setting. The only additions are this report and the bounded probes in
[`probes/`](probes/).

## Identity of what was read

| Item            | Value                                                                                     |
| --------------- | ----------------------------------------------------------------------------------------- |
| Source revision | `f804db6ae` (task context `fcc8ffcf0` plus a plan-only doc commit)                        |
| Pierre package  | `@pierre/diffs` `1.5.2-oaink.6` (`package.json:72`)                                       |
| Vendor tarball  | `vendor/pierre/pierre-diffs-1.5.2-oaink.6.tgz`, sha256 `08cc4108…4e9e4da9`                |
| Installed copy  | `diff -rq` of tarball `package/dist` against `node_modules/@pierre/diffs/dist`: identical |
| Bun             | 1.4.4 (canary build `da867c60b` reported by `bun test`)                                   |

The Pierre line references below point to `node_modules/@pierre/diffs/dist/components/CodeView.js`,
which is the same file as the copy in the tarball.

## Evidence classes

- **Source-confirmed:** follows from the cited code alone.
- **Probe-demonstrated:** observed by running a probe in this folder, which uses real LAZERS
  modules and the installed Pierre `CodeView`.
- **Plausible:** consistent with the source and the Desktop report, but not demonstrated.
- **Untested:** not exercised.

Probe output is deterministic across repeated runs (the Pierre probe ran 3 times and gave
identical numbers). Happy DOM has no layout engine. The Pierre probe stubs a 600 px viewport
and stores `scrollTop` on the scroll host; Pierre computes everything else from its own item
metrics. Probes therefore demonstrate ordering and arbitration. They do not reproduce real
font metrics, wrapping, sticky paint or the timing of native scroll events. Regular Desktop
remains the proof for repairs.

## Pierre's scroll model

These are the facts that determine every finding below.

```
scrollTo(target)            CodeView.js:605-622
  pendingLayoutAnchor = undefined
  pendingScrollTarget = target        ← one slot: the last caller wins
  render()                            ← queued to rAF (UniversalRenderingManager.queueRender)

updateItem(item)            :642-654
  markItemLayoutDirty; render()       ← queued

render(true)                :793-799  dequeues the frame and computes it now

computeRenderRangeAndEmit   :1615-1730
  anchor = getScrollAnchor(scrollTop) ← first visible item, or a LINE inside a partly visible item (:1880-1930)
  if layout dirty: relayout, then scrollTop := resolveAnchoredScrollTop(anchor)
  target = pendingScrollTarget ? resolve(pendingScrollTarget) : scrollTop   (:1557-1580)
  ...
  if pendingScrollTarget settled (scrollTop == target top): clear it (:1715-1718)

wheel / touchstart / pointerdown / keydown on the root → clearPendingScroll (:397-400, :1817-1821)
```

Pierre therefore keeps the reading line in place when items above it change height (layout
anchor), and it applies one programmatic target. A position target outranks the layout anchor
because `computeTargetScrollTopForFrame` returns the target's position.

## Findings by system and cause

### S1. Scroll arbitration: the adapter replaces Pierre's anchor and pending jumps (C2, part of C1)

**Source-confirmed.** `ReviewCodeView` wraps item updates, list replacement, `headerKey`,
option and pool changes in capture/restore (`renderer/code-view.tsx:219-229, 249-262,
263-286, 287-307, 309-321`). `restoreReadingAnchor` always ends with
`view.scrollTo({ type: "position", position: top + offset })` (`reading/anchor.ts:44-47`).
Each update therefore:

1. overwrites any pending programmatic target (a file-list jump, a next-change line, a pinned
   range) with a pixel position captured **before** that target was applied;
2. clears Pierre's `pendingLayoutAnchor`, and its absolute position outranks Pierre's line
   anchor;
3. when the updated file is not mounted (`render()` is only queued), reads
   `getTopForItem()` **before** relayout, so the "restored" position is the old pixel value.

**Probe-demonstrated** (`probes/pierre-scroll.probe.ts`). 12 placeholder files, each 1156 px:

| Case                                                                                      | Expected scrollTop                  | Observed                                               |
| ----------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------ |
| `scrollTo(item file-08)` alone                                                            | 9248                                | **9248** (healthy)                                     |
| jump to file-08, then the adapter's `updateItem` of mounted file-00 before the next frame | top of file-08 (15324 after growth) | **0**                                                  |
| jump to file-06, then `updateItem` of unmounted file-11 before the next frame             | 13012                               | **0**                                                  |
| reading file-07 at offset 268; unmounted file-02 above grows through the adapter          | offset 268                          | **offset −5840** (the view shifts by the growth delta) |
| same growth through Pierre's `updateItem` alone, without the adapter's restore            | offset 268                          | **offset 268**                                         |

This explains C2's "list entry selected, viewport still on the first `database-schema.ts`
diff". `jumpTo` calls `scrollTo` (`panel.tsx:707-714`). Any file load that lands before the
jump's frame settles calls `onItem → handle.updateItem` (`panel.tsx:474`, `session.ts:544`),
and the restore sends the view back to where it was. Neighborhood loads are always in flight
while bodies arrive, which is the C1/C2 condition. The same overwrite applies to
`navigateAcrossFiles`' line target (`reading/change-navigation.ts:61-67`), since neighbors of
the target keep loading, and to `applyReviewTarget`'s range (`loading/navigation.ts:150-159`).
It also applies during inventory paging: every `publish()` replaces `items`
(`session.ts:232-239`), and the items effect restores a position.

Awaiting `ensure()` in `jumpTo` would **not** fix this. The probe's clobbering update comes
from another file, and `navigateAcrossFiles` already awaits `ensure` and is still exposed.

**Plausible, not demonstrated:**

- _LZ-292 "downward scroll did not advance"._ `getScrollTop()` returns Pierre's cached value
  until a `scroll` event marks it dirty (`:1989-1995`, `:1810-1816`). If a load lands after
  the user's wheel moved the root but before the `scroll` event is handled, the restore captures
  the stale value and undoes the scroll. This was not reproduced. Happy DOM does not model
  native event timing.
- _Pool replacement_ (`code-view.tsx:287-307`) builds a new `CodeView`. A pending jump or line
  target on the old instance is lost, and the restore is pixel-only. The highlighter pool
  arrives early in a mount, often while bodies load.
- _Mode, split, wrap and `headerKey` changes._ `setOptions` captures Pierre's own anchor
  (`:756`). The adapter then replaces it with a pixel offset that does not preserve the line
  when wrapping changes row heights. Untested.

### S2. Load ownership and progressive publication (C1, C2 pinned and change navigation)

**Source-confirmed, probe-demonstrated** (`probes/session-races.probe.ts`).

- _The placeholder renders fabricated source rows._ `placeholderDiff` builds newline-only
  lines whose hunk starts at line 3 after `collapsedBefore: 2` (`session.ts:60-110`). For a
  one-line hunk, `estimatedRows` is 7. The probe prints `estimatedRows 7, collapsedBefore 2,
lines 3–9, every line "\n"`. That matches C1's "line numbers 3–9 and `2 unmodified lines`,
  no text" exactly. Neither the header nor the theme marks `waiting` or `loading`: the header
  `Switch` only matches `ready`, `opaque`, `failed` and `unavailable`
  (`panel.tsx:872-901`), and `theme.ts` has no placeholder styling.
- _An explicit `ensure()` is not protected from the neighborhood._ `ensure(far)` starts a load.
  The next `near(ids)` that leaves out `far` (every `onRendered`, `panel.tsx:678-679`) aborts
  it and resets it to `waiting` (`reading/neighborhood.ts:33-47`). `ensure` then resolves
  without a result. Probe: `phaseAfterEnsure "loading" → "waiting"`, item still a placeholder.
  The control without `near` reaches `ready`.
  - Consequence for pinned navigation: `applyReviewTarget` rejects with _"The pinned source
    could not be loaded. No location was applied."_ and makes no scroll. The probe's control
    applies the range. In the panel, a pinned target is applied while the reader is elsewhere,
    and `onRendered` fires on every Pierre frame, so this race is realistic.
  - Consequence for next/previous change: `navigateAcrossFiles` sees `phase !== "ready"`
    and **skips the file** (`change-navigation.ts:56-59`). This is a source-confirmed path that
    the existing test does not cover.
  - The existing test _"a file that leaves the neighborhood is aborted and returns to waiting"_
    (`session.test.ts:218`) encodes the neighborhood half of this behavior. A repair must keep
    that behavior for unpinned files only.
- _Bodies wait for the whole inventory._ `near()` returns until `complete`
  (`neighborhood.ts:15`), and `ensure()` awaits `inventorySettled` (`session.ts:346-350`). Live
  first awaits every head layer, then up to `|paths|` bounded base `fileAt` lookups
  (`session.ts:256-292`). The existing test _"defers near reads until every side of the paged
  inventory is known"_ (`session.test.ts:189`) encodes this.
- _Text waits for analysis and sections._ `readFileProjection` awaits texts, then analysis,
  then the match, then sections, before one `publishReadyFile` (`session.ts:417-443`). Analysis
  failures fall back to a line diff (`:482-498`), and section failures become `undefined`
  (`:430-435`). The blank placeholder persists through all four stages.
- _A failed file keeps its blank numbered placeholder._ The header offers Retry
  (`panel.tsx:895-899`), and `retry` reloads (`session.ts:357-364`). `near` never retries
  `failed` files (`neighborhood.ts:53`).

**Plausible:** each inventory `publish()` re-sorts with `orderReviewFiles`, by rank, changed
lines and path (`importance.ts:181-191`). As Live base rows arrive, status and changed-line
counts can change, so items reorder under the reader during paging. Every `publish()` is also
an S1 restore. Untested against a paged Live fixture.

### S3. Reading identity: two predicates for "the file being read" (C2 next change, remount)

**Source-confirmed, probe-demonstrated.** `captureReadingAnchor` picks the last mounted item with
`top <= scrollTop`, the file that contains the viewport top (`reading/anchor.ts:26`).
`panel.tsx:676-677` `topPathOf` picks the first mounted item with `top + 1 >= scrollTop`,
the first file that **starts** at or below the viewport top. If none is mounted, it falls back
to `ids[0]`, which can be an overscan file above. Probe, reading mid-file-07:
`topPathOf = file-08` and `captureReadingAnchor = file-07`.

Consequences, source-confirmed from the call sites:

- `step()` uses `topPathOf` as `currentPath` (`panel.tsx:691-706`). Without a selection,
  next change from the middle of file-07 starts after file-08, so it skips the rest of file-07
  and all of file-08. With no file start mounted, the `ids[0]` fallback can be the file
  _above_, and "next" then moves backwards.
- `onRendered` saves `topPath` (`panel.tsx:678-688`), and returning to the comparison
  scrolls to that item's start (`panel.tsx:665-674`). Remount restores the _next_ file, at
  line 1 of that file, not the line being read.
- Mode and integration changes intentionally save `topPath: ""` (`panel.tsx:782-783,
812-818`). A return to line 1 after a mode change is designed behavior. This explains the
  report's "earlier resets during mixed navigation/mode changes" without a toggle defect.

### S4. Within-file traversal picks the farthest earlier region

**Source-confirmed, probe-demonstrated.** `navigateWithinFile` uses `regions.find(...)` in
both directions (`change-navigation.ts:37-39`). `pierreRegions` emits regions in ascending
hunk order (`renderer/structural.ts:135-163`). Probe with regions `[10, 50, 90]`:
previous change from line 100 → **10** (expected 90); next change from line 5 → 10 (correct).
**Uncertain:** `region.line` is on the region's own side, but it is compared with
`selection.startLine/endLine` without checking the side. Whether mixed-side files misorder was
not tested.

### S5. Comparison scope presentation (C3): counts follow the contracts; the copy hides them

**Source-confirmed contracts**, which must be read before judging counts:

| Mode    | Base → head                                                                                                                                                                   | Source                                      |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Task    | `taskChainBase(latest attempt)`: walks back while `previous.artifact === current.base_commit` → latest artifact                                                               | `comparisons/selection.ts:125-134, 343-355` |
| Attempt | `attempt.base_commit` → `attempt.artifact`                                                                                                                                    | `selection.ts:136-145`                      |
| Plan    | registered target base → local target head; **without a target:** plan-home baseline (`explicit-baseline` base commit, else home `sourceHead`, else `baseCommit`) → home head | `comparisons/plan-range.ts:10-37`           |
| Live    | task chain base → captured live head                                                                                                                                          | `selection.ts:238-252`                      |

LZ-306 Task 199 against Attempt 186 is consistent with a chain base earlier than that attempt's
base. Plan 216 against "No native plan target is available" is the designed fallback: the plan
compares from the plan-home baseline. The defect is the copy.
`planScopeSummary` reports only the missing target (`ui/integrations/plan-scope.ts:14,
17-34, 52`) and never names the range actually shown. The per-attempt artifact identities were not
checked against LZ-306's database, so the counts are _consistent with_, not _proved by_,
these contracts.

The clipped string is `integrationLabel` (`ui/integrations/label.ts:3-20`): four `·`-joined
clauses, each with an `"… unavailable"` fallback. It renders as an `<option>` in a
`size=5` `<select>` capped at `max-width: 22rem` (`ui/integrations/window-select.tsx`).
Options cannot wrap, so a native integration without target metadata produces
`target unavailable · target range unavailable · source attempt unavailable · source artifact
757de82`, clipped. `.lz-review-target` and `.lz-review-plan-target-summary` are single-line
ellipsis (`panel.css:54-71`). Width and clipping need a Desktop check; Happy DOM cannot measure
them.

## Healthy paths retained

- A jump with no concurrent update lands exactly (probe `jumpAlone`).
- Pierre's own layout anchoring keeps the reading offset when content above changes (probe
  `pierreOnlyUpdateAbove`). The repair should rely on it, not replace it.
- Forward and reverse scrolling with loaded bodies work (Desktop report). User wheel and pointer
  input inside the root clear pending targets (`CodeView.js:397-400`).
- File-list toggle: the report's ~150→~146 retention is consistent with Pierre's resize
  anchoring (`:1822-1863`). No standalone toggle defect is claimed.
- Comparison isolation and disposal: inventory rows outside the comparison throw
  (`session.ts:243-250`). `dispose()` aborts every load, clears maps and callbacks
  (`:171-192`), and stale results are dropped by `ownsLoad` (`:445-447`). The panel remounts
  `ReviewCodeView` per session (`panel.tsx:1184`), and `headerKey` disposes stale headers. The
  existing tests cover these.
- Retry is wired for failed files and the highlighter. Analysis and section failures degrade to
  a line diff instead of failing.

## Coherent correction brief

These are four repair boundaries, not one task per finding. B1 and B2 fix C2. B2 and its
presentation part fix C1. B3 and B4 are small and can ride with B1. B5 is independent UI copy.

**B1 — One scroll authority (renderer/code-view.tsx, reading/anchor.ts).** Do not issue a
position `scrollTo` after `updateItem`, `setItems`, `setOptions` or `headerKey` redraws.
Pierre's dirty-layout anchor already preserves the reading line. Never replace an explicit
pending target (jump, change, pinned range, section) until it settles or the user interacts.
Pierre exposes `pendingScrollTarget` only as a field, so either track explicit targets in the
adapter until Pierre reports them settled, or add a tiny fork accessor. That is a vendor
decision for Architect. Keep a restore only where Pierre's state is truly lost (pool
replacement): restore a line anchor and reissue any pending explicit target.

**B2 — Load ownership and progressive bodies (session.ts, reading/neighborhood.ts,
loading/navigation.ts).** An explicit `ensure` pins its path against neighborhood aborts
until it settles or a newer explicit request supersedes it. Publish source text as soon as both
sides arrive (line diff, with a version bump), then upgrade with analysis and sections. B1's
anchoring makes that second geometry change safe. Decide whether known inventory rows may load
before every Live base lookup finishes. That touches the Live base-unknown contract
(`unavailableBase`), so it is a contract choice. Make waiting and loading visibly distinct
(header state plus a placeholder without fabricated line numbers).

**B3 — One reading-position identity (panel.tsx topPathOf, reading/anchor.ts, state
`topPath`).** Export one predicate (the file containing the viewport top) and use it for the
traversal origin, saved `topPath`, and restore. Persist file + line, not file only.

**B4 — Nearest earlier region (reading/change-navigation.ts).** Use `findLast` for
direction −1, and compare on a consistent side.

**B5 — Scope copy (ui/integrations/label.ts, plan-scope.ts, presentation.tsx,
panel.css).** Name the range shown ("plan-home baseline → current head; no registered target")
and short integration labels, with details in `title`. Omit clauses that are all
"unavailable". No count changes.

### Regressions that prove the repairs (actual content and position)

| ID  | Layer                                                                                                                      | Assertion                                                                                                                                                                                            |
| --- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | renderer, real Pierre in Happy DOM (extend `test/code-review/renderer-lifecycle/`, reuse `probes/pierre-scroll-entry.tsx`) | jump, then a mounted and an unmounted file update before the frame: `scrollTop === topOf(target)`, and the target header plus its first loaded source line text are mounted                          |
| R2  | same                                                                                                                       | reading mid-file; a file above grows; another file updates on screen; split, wrap and mode toggle: the first visible row's **source text and line number** are unchanged                             |
| R3  | session, registered fixture                                                                                                | `ensure(far)` then `near(elsewhere)`: `ready`, and `textsOf(far)` equals the fixture source; `applyReviewTarget` under `near` selects and scrolls the range; next change does not skip a pinned file |
| R4  | session                                                                                                                    | with deferred analysis and sections, source text publishes first and then upgrades; the placeholder has no numbered rows and an accessible loading state                                             |
| R5  | traversal                                                                                                                  | regions `[10,50,90]`, previous from 100 → 90                                                                                                                                                         |
| R6  | panel                                                                                                                      | mid-file reading: next change goes to the next region **below the viewport in the same file**; remount restores the same file and line                                                               |
| R7  | cold, warm and rapid navigation                                                                                            | cold jump before bodies load, warm jump after, and rapid alternating jumps: the last request wins, and bodies show actual source                                                                     |
| R8  | lifecycle                                                                                                                  | dispose during an in-flight pinned navigation and pool replacement mid-jump: no late scroll and no errors                                                                                            |

Callback-only checks ("`scrollTo` was called with …", the shape of the existing
`change-navigation.test.ts` and `loading/navigation.test.ts`) are not enough for R1, R2, R6
or R7. Every R1/R2/R7 result in Happy DOM uses stubbed geometry. Wrapping heights, sticky
headers, narrow layout, and native wheel/scroll event timing need regular Desktop confirmation
after integration, as the reproduction authority requires.

## Checks run (exact commands, this checkout, unchanged source)

| Check                                                                                                                                                                                                                                           | Result                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `bun test --timeout 120000 src/code-review/ui/session.test.ts src/code-review/ui/reading/ src/code-review/ui/loading/ src/code-review/ui/renderer/structural.test.ts test/code-review/reading-experience/ test/code-review/renderer-lifecycle/` | 66 pass, 0 fail, 236 expects, 15 files, 7.1 s                                                   |
| `bun test --timeout 120000 src/code-review/ui/adapters/ src/code-review/ui/model/ src/code-review/ui/integrations/ test/code-review/consumer-integration/`                                                                                      | 92 pass, 0 fail, 314 expects, 25 files, 9.0 s                                                   |
| `bun run design/reviews/changes-desktop-source-audit-20261129/probes/session-races.probe.ts`                                                                                                                                                    | observations quoted in S2 and S4                                                                |
| `bun run design/reviews/changes-desktop-source-audit-20261129/probes/pierre-scroll.probe.ts`                                                                                                                                                    | observations quoted in S1 and S3; no console errors or warnings; one-shot Vite build, no server |

None of the passing suites asserts the defects above. Two tests intentionally encode the
behavior that B2 must narrow (`session.test.ts:189, 218`).

## Fallow references

- Before: runtime baseline `c4b211d9-19d1-480d-a726-293a7bfc649e` (completed). In scope:
  `ReviewPanel` is a 1215-line function with fan-out 40 (`panel.tsx:129`). `ReviewCodeView`
  is 290 lines (`code-view.tsx:45`), with unused exports `FILE_HEADER_HEIGHT`,
  `SEPARATOR_HEIGHT` and `LINE_HEIGHT` (`code-view.tsx:23-27`). `ReviewSession.load` is
  82 lines (`session.ts:222`). These are context for B1–B3 placement: put new behavior in new
  files beside them, not in `panel.tsx`.
- After: no production source changed, so the baseline still describes `src/`. The follow-up
  is recorded by the runtime when this task finishes.

## Coverage gaps and open questions

- Not reproduced: the LZ-292 stale-scroll race; pool replacement mid-jump; wrap or split
  pixel drift; Live reordering during paging; mixed-side region ordering; LZ-306 count
  identities against stored artifacts.
- Not exercised: comparison switch during in-flight loads in the full panel, tab remount
  through the host, unchanged-region expansion during pending targets, and narrow layout.
- The Pierre probe's reading offset settles at 268 for a requested 300. The 32 px matches
  `FILE_HEADER_HEIGHT` (sticky header handling). It does not affect the comparisons, which
  are relative.
- No Desktop, service, bundle or window was touched, so the LZ-293 native probe was
  undisturbed.
