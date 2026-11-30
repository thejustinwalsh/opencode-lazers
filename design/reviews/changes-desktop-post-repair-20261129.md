# Changes composed repair qualification

## Status

Source composition is staged; **regular Desktop qualification is pending**.
This file is a handoff, not evidence that an unperformed walkthrough passed.
The driver selected the existing regular Desktop. No separate profile or window
reload is authorized. Runtime integration/cleanup must not be inferred from this
file's existence.

## Candidate

| Participant             | Retained attempt                       | Source artifact                            |
| ----------------------- | -------------------------------------- | ------------------------------------------ |
| LZ-308 reading/loading  | `2436ab6f-7a7b-4956-8b59-dc2c41138b1e` | `36384b778f65b01769055c22f27b88447be6bec9` |
| LZ-309 comparison scope | `ce8dd7f0-b117-4355-968e-42058f6fd2ff` | `7e97572ea6cab239964bce7712305edc4316654b` |

The Architect composed both artifacts without textual conflicts at
`48b44d904d56f8dc6248e3b01b0837faa48748d8`, on
`integrate/changes-composed-20261129`. The adjacent integration setter retains
LZ-308's reading reset and LZ-309's validated scope selection. Subsequent review
fixes, checks, final commit and built GUI identity must be recorded below.

Independent source review confirmed LZ-308's session-and-renderer restoration and
post-render anchor retry. Its remount fixture still does not prove actual
ReviewPanel restoration. LZ-309's final repair removes the inline width override;
CSS now applies both the available-width and 22rem caps.

## Verification ledger

| Evidence                                   | Result                                                                            |
| ------------------------------------------ | --------------------------------------------------------------------------------- |
| Implementor checks on each source artifact | Reported passing; retained runtime receipts own their exact commands and outcomes |
| Composed registered Auditor review         | Pending                                                                           |
| Composed quality and behavior checks       | Pending                                                                           |
| Final source/target commit and GUI hash    | Pending                                                                           |
| Loaded GUI provenance in regular Desktop   | Pending driver observation; a disk hash alone is insufficient                     |
| Regular Desktop cases below                | Not run                                                                           |

Happy DOM and stubbed geometry are supporting regressions, not layout or reading
position evidence. Delayed races or pool transitions count as observed only when
they actually occur; unavailable timing controls remain explicit limits.

## Driver walkthrough

Use a retained real comparison with readable source, initially LZ-308's retained
Attempt. Record task/attempt/comparison IDs, displayed mode and exact pinned
base/head. Useful files are `src/code-review/ui/panel.tsx` and
`src/code-review/ui/session.ts`. Choose actually rendered change regions rather
than assuming hidden unchanged lines are visible.

| Case                     | Action                                                                                                           | Required observation                                                                                                                                       |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cold and warm source     | Open a cold file, then revisit it                                                                                | Loading is not numbered blank source. Record actual destination text, file header, side, line and offset after load.                                       |
| Previous/Next            | Record three change-region locations; traverse backward, forward and across files                                | Each click advances to the nearest appropriate region without repeating or skipping the current file.                                                      |
| Supersession             | Request cold A, immediately request B; observe completion of A                                                   | B remains authoritative in content/header/selection/position. Record whether A was genuinely deferred.                                                     |
| User cancellation        | Begin a genuinely deferred jump, then wheel, drag the scrollbar or use a navigation key                          | No late jump after the user's action. Do not claim deterministic cancellation if no deferred operation occurred.                                           |
| Large-scroll persistence | Make one scrollbar jump beyond previously mounted rows; allow rendering without a second scroll                  | Capture the destination source line and offset. Close/reopen the panel on the same pin; restore that location.                                             |
| Details remount          | Record a visible source line and offset; collapse/reopen Details                                                 | The same session's fresh renderer restores the same source line and offset.                                                                                |
| Reading stability        | Load files above the reading location and allow metadata enrichment                                              | Existing visible text and position remain stable; record any actual pool replacement separately.                                                           |
| Pool settlement          | During an actual multi-frame pool transition, navigate; repeat with user cancellation                            | Assert destination text/header and measured line/offset, not only scrollTop. If no transition is observable, mark this case unproved.                      |
| Scope and authority      | Inspect Task, Attempt, Plan and landed comparisons with distinct ranges                                          | Scope matches the actual pinned identity; source provenance and landed target range remain distinct. No home-fallback claim during loading/error/mismatch. |
| Narrow controls          | Set the Changes pane to 360px and 420px; use long integration labels, keyboard navigation and window replacement | Primary scope wraps visibly. Record selector/container bounds and overflow; selected value survives paging. Full provenance is accessible.                 |

Changing the pin or integration must not inherit another comparison's saved
reading anchor. Different file counts alone are not a defect.

## Observations, repairs and final judgment

Pending. Record each actual result, candidate/build identity, failure and
repair/recheck here before claiming completed Desktop qualification.

## Registered Auditor source review receipt (2026-11-29)

This is a source and automated-check review by the registered Auditor role
(OpenCode session `ses_dd69ab588ffe89sN7EGwO4IT7T`, working in the candidate
worktree). It records no integration-review database entry, no review ID and no
Desktop observation. The Desktop cases above remain **pending driver
observation**.

| Field         | Value                                                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Participants  | LZ-308 `36384b778f65b01769055c22f27b88447be6bec9`; LZ-309 `7e97572ea6cab239964bce7712305edc4316654b`                              |
| Target base   | Root `bdd865e3e198cfa8613458de765d1d6d4b72b14e` (current `main` has moved on; not merged here)                                    |
| Candidate     | `/Users/tjw/.local/share/opencode/worktree/b5da4c/review-changes-composed-20261129`, branch `integrate/changes-composed-20261129` |
| Reviewed head | `f226d450a686d8eb9ec0a53a5c026f5ad280b8e9`                                                                                        |
| Fix commit    | `6cfb241b9` fix(review): order pure-deletion hunks against the reading position                                                   |
| Final commit  | the commit that adds this section (child of `6cfb241b9`)                                                                          |
| GUI bundle    | `dist/gui-experimental.cjs` sha256 `2293099b8614797199541bda65128aa55918d65e22092e97ef1e3db2dc3b87c4`, built at `6cfb241b9`       |

### Findings

1. **Fixed (production bug).** Next/Previous from an unselected reading row
   compared only regions on that row's side, so a pure-deletion hunk between two
   additions was skipped (`reading/change-navigation.ts` `adjacentRegion`).
   Line-diff regions now record the other side's line they sit before
   (`renderer/structural.ts` `pierreRegions`), and the fallback orders them by
   it. Red/green: three new cases in `reading/change-navigation.test.ts` failed
   before the fix and pass after.
2. **Corrected (follow-up).** The earlier note that structural-engine regions
   lack a peer line was wrong about production. `session.ts` takes every file's
   regions, structural or line, from `pierreRegions` over the built Pierre diff.
   For a structural file, `toPierreDiff` builds that diff from the engine's
   `alignedLines` and hunks, so its coordinates and peers already follow the
   actual alignment. The separate `changedRegions` producer had no callers. It
   sorted mixed base/head line numbers and carried no peer, so `65ec95389`
   removes it. New tests in `reading/structural-navigation.test.ts` run from the
   producer through navigation with divergent base/head coordinates:
   - a pure deletion between insertions, reached from head context on either
     side;
   - an insertion reached from a base reading row;
   - insertions at the beginning and end of the file;
   - region-to-region steps across sides.
     They assert the target side, line and the source text there. Five of the
     seven fail on the pre-fix `f226d450a` sources and all pass now. No known
     structural navigation defect remains.
3. **Confirmed, no change.**
   - Restoring a session and renderer applies only to an exact comparison and
     request key. It waits for source only, and settles through the shared
     navigation arbiter. The restore offset is correct for the configured
     sticky header (`stickyHeaders: true`, header 32 px, Pierre `align: "start"`
     subtracts the sticky offset).
   - The renderer no longer captures and restores its own anchor on
     `updateItem`/`setItems`. Pierre's `CodeView` corrects layout-dirty scroll
     itself, so this is correct, not a regression.
   - One arbiter (A→B, wheel/pointer/key cancellation, section select, jump)
     owns navigation, and source-only `ensureSource` never rejects, so
     `restoring` always clears. Explicit loads hold ownership against
     neighbourhood aborts, and ready loads are kept. Placeholder rows are hidden
     and excluded from the saved reading line.
   - The plan-home fallback appears only for a settled, current, non-integration
     plan comparison of the same project and task. Landed labels use a
     bijective 25-character base-36 UUID form, are unique and at most
     64 characters, and full provenance is in `<details>`. The window selector
     uses `max-width: min(22rem, 100%)` in CSS, controls are capped to the
     container, and the selected value is re-applied when options are replaced.
4. **Not proven automatically.** No automated test drives the actual
   ReviewPanel through A/B navigation, a multi-frame pool replacement or the
   360/420 px geometry; the existing tests use the session and Pierre fixtures.
   These remain Desktop cases.

### Declared checks

| Command                                                                                                                                                                                                                                                      | Exit | Result                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run verify && git diff --check` (at `f226d450a`)                                                                                                                                                                                                        | 0    | It reformatted only this document's tables.                                                                                                                                                                                                                     |
| `bun test --timeout 120000 src/code-review/ui/ test/code-review/reading-experience/ test/code-review/renderer-lifecycle/ test/code-review/progressive-loading/ test/code-review/scope-presentation/ test/code-review/consumer-integration/` (at `f226d450a`) | 0    | 202 pass, 0 fail, 57 files                                                                                                                                                                                                                                      |
| `bun run build:gui` (at `f226d450a`)                                                                                                                                                                                                                         | 0    | built; bundle evaluates without a renderer process global                                                                                                                                                                                                       |
| `bun run verify && git diff --check` (with the fix)                                                                                                                                                                                                          | 0    | clean                                                                                                                                                                                                                                                           |
| the same `bun test` command (with the fix)                                                                                                                                                                                                                   | 0    | 205 pass, 0 fail, 57 files                                                                                                                                                                                                                                      |
| `bun run build:gui` (at `6cfb241b9`)                                                                                                                                                                                                                         | 0    | hash above                                                                                                                                                                                                                                                      |
| `lz-fallow-audit` (from the candidate worktree), before and after                                                                                                                                                                                            | —    | verdict warn, 0 errors; the same 5 introduced complexity warnings before and after both fixes (rerun at `65ec95389`) (`panel.tsx:702`, `panel.tsx:939`, `change-traversal.ts:34`, `session.ts:366`, `scope-presentation/rendered.test.ts:9`); the fix adds none |

Omitted: Desktop walkthrough cases (driver-owned, pending); server build (no
server source in this candidate).

### Final composition with current main (2026-11-29)

The Parent merged current `main` `84107380` into this branch at
`846ec5050f9f5787bfa111a57fc2c68a27472c14`. That `main` contains the driver
guidance `c482`, the selective cancel `009a55020` and the reviewed LZ-321. The
merge brings no 305 or `858` code and no change under `src/code-review/`
(`git diff --stat d86888176 846ec5050 -- src/code-review` is empty). The target
base for landing is now `main` `84107380`, not `bdd865e3e`.

| Command (at `846ec5050`)                                                                                                                                                                                                                                                                                                                      | Exit | Result                                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ----------------------------------------------------------------------------------------------------- |
| `bun run verify && git diff --check`                                                                                                                                                                                                                                                                                                          | 0    | clean, nothing reformatted                                                                            |
| `bun test --timeout 120000 src/code-review/ui/ test/code-review/reading-experience/ test/code-review/renderer-lifecycle/ test/code-review/progressive-loading/ test/code-review/scope-presentation/ test/code-review/consumer-integration/ ./test/studies/system-one/ scripts/planning-report.test.ts src/planning/decision/deciders.test.ts` | 0    | 238 pass, 0 fail, 62 files                                                                            |
| `bun run build:gui`                                                                                                                                                                                                                                                                                                                           | 0    | `dist/gui-experimental.cjs` sha256 `33efa09efd0d4ef8601a1afd5b2fe8d0abfffe8acce67fa4ecaf88b350e78078` |

The GUI hash changed from `2293099b…` because `main` brings bundled modules
outside the Changes UI, such as `src/task.ts`. This composed hash is the one to
verify in Desktop. Fallow was not rerun: no Changes UI source changed since the
`65ec95389` audit (verdict warn, 0 errors, the same 5 complexity warnings).
No known structural navigation defect remains. All Desktop walkthrough cases
above remain pending driver observation; nothing here claims a Desktop pass.
