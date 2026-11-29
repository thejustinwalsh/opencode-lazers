# Integration audit — retained header lifecycle (LZ-303)

## Registered Auditor review (direct Architect review)

- Agent: registered `auditor` agent, `anthropic/claude-opus-5-5` (mapping revision 4, no
  variant override), same retained native session. A prior turn on this session was
  refused by the role gate (`Implementor requires an admitted runtime assignment`); after
  root repair `26d8d910` the loaded role read `src/auditor.md` and the composition normally.
- Reviewed: `ba5a227d8` (contains `30e00d9c7` ⊃ `ef1d08f28`, and `f37fff8aa`) against base
  `cea561ab4`. Direct review; no task bootstrap, Fallow baseline or full scan.
- Finding: `f37fff8aa` is sound. The forced redraw depends on `options()` returning fresh
  callback closures: Pierre's `setOptions` compares options by reference
  (`areObjectsEqual`), bumps `renderOptionsRevision`, and mounted items then render with
  `forceRender`, which bypasses partial render and reaches `renderCustomHeader` →
  `headerFor`. Unmounted stale entries are disposed after the render; later mounts build
  new-key roots through the `headerFor` key check. Either effect order (items or key
  first) ends with live roots only; the regression covers both.
- Action: comment in `code-view.tsx` now names that dependency. No behavior change.
- Distinction kept: the panel mounts `ReviewCodeView` under `<Show when={session()} keyed>`,
  so `headerKey` is constant per adapter instance in the shipped panel; the stale-header
  repair is adapter hardening, not the Desktop `replaceChild` cause.
- Checks (direct exit codes, no pipe masking): `bun run verify` 0; focused suites
  (`renderer-lifecycle`, `ui/renderer`, `ui/reading`, `reading-experience`) 0, 27 pass /
  0 fail / 112 expects; `bun run build:gui` 0; `git diff --check` 0.
- Judgment: no additional code defects; hardening is fit to integrate. The Desktop
  `NotFoundError` remains unreproduced and unexplained (see below); driver probe pending.

## Earlier general-role pass (evidence inherited, not a native Auditor review)

- Route: same session and model, prompted as a general role, resumed after an earlier 401
  that occurred before any model work.
- Composition: `renderer303-compose`, staged `30e00d9c7` (original artifact `ef1d08f28`,
  task `3e407bc5`, attempt `aafd0a05`) on base `cea561ab4`. Ancestry preserved; no rewrite.
- Verified code commit: `f37fff8aa`.

## Findings

| #   | Finding                                                                                                                                                                                                                                                                                                                                                                                                                | Action                                                                                                                                                                                                                                   |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `ReviewPanel` renders `ReviewCodeView` inside `<Show when={session()} keyed>`, so a session change remounts the adapter and `headerKey={s()}` is constant per instance. The candidate's per-session refresh is a no-op in the shipped panel; the stale same-id header it repairs comes from the adapter contract, which the panel never exercises.                                                                     | Retained as an adapter-contract hardening (authorized). Not a Desktop root cause.                                                                                                                                                        |
| 2   | Adapter defect in the candidate: when `items` and `headerKey` change in one batch with items written first, the list effect redraws and builds new-key roots, then the owner effect disposes **all** roots and calls an unforced `render(true)`. Pierre skips unchanged files (`FileDiff.render` early return), so `renderCustomHeader` is not called again and mounted headers stay attached to disposed Solid roots. | Fixed: the owner effect calls `setOptions(options())` (bumps Pierre's render revision, forcing mounted files back through `headerFor`), then disposes only remaining stale-key entries.                                                  |
| 3   | Test coverage only changed key then items in separate ticks, which hides #2, and did not check root liveness.                                                                                                                                                                                                                                                                                                          | Regression now asserts every mounted header belongs to a live root, and adds a batched items-then-key comparison change (`attempt-c`). It failed before the fix (`Mounted a disposed header root for src/conflict.ts`) and passes after. |
| 4   | `replaceChild` path: `applyHeaderToDOM` replaces Pierre's own shadow-root `headerElement`; the adapter's content goes into a light-DOM slot after that call. Release (`cleanUp(true)`) and container changes clear `headerElement`. No adapter path was shown to detach Pierre's cached header.                                                                                                                        | No fix.                                                                                                                                                                                                                                  |

## Remaining concern — Desktop `NotFoundError` unproven

The original `FileDiff.applyHeaderToDOM` → `shadowRoot.replaceChild` → `CodeView.computeRenderRangeAndEmit`
exception is **not reproduced and its cause is not established**. One unverified lead: Pierre
invokes the item `onPostRender` synchronously inside its render loop, including the `unmount`
phase from `releaseRenderedItem`. The adapter forwards every phase to `panel.onRendered` →
`session.near` / `save`; if any synchronous consumer re-enters `view.render(true)` or
`scrollTo` mid-loop, Pierre's per-item header state could diverge. Investigating this probably
means changing callback-phase handling in the adapter or the vendored Pierre fork, so the audit
reports it rather than changing it blindly.

Regular Desktop walkthrough (README steps) is **pending root observation**. No Desktop session,
reload, service or verification profile was used in this audit.

## Checks (executed in this composition)

| Command                                                                                                                                                        | Result                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `bun install --frozen-lockfile`                                                                                                                                | no changes                                                           |
| `bun run verify`                                                                                                                                               | exit 0; no type errors; renderer and lifecycle-test paths lint clean |
| `bun test --timeout 120000 test/code-review/renderer-lifecycle/ src/code-review/ui/renderer/ src/code-review/ui/reading/ test/code-review/reading-experience/` | 27 pass, 0 fail, 112 expects, 7 files                                |
| `bun run build:gui`                                                                                                                                            | built; bundle evaluates without renderer global                      |
| `git diff --check`                                                                                                                                             | clean                                                                |

`test/code-review/review-ui/` holds a harness without test files, so it was not run. No full
analyzer scans were repeated.

## Target reconciliation checks (registered Auditor, same session)

- Composition tested: `f3f7afede`, Architect's merge of main `ad209e138` (includes
  `5b6826d73` Models nit and `26d8d910` direct-Auditor fix) into reviewed `c667a95a0`.
  `git diff c667a95a0..f3f7afede` touches eight plan/Auditor/Models/roles files and no
  reviewed renderer or test code.
- Checks (direct exit codes): `bun run verify` 0; `bun test --timeout 120000` on
  `renderer-lifecycle`, `ui/renderer`, `ui/reading`, `reading-experience`,
  `src/runner/roles.test.ts`, `src/models/prices-label.test.ts` 0, 32 pass / 0 fail /
  165 expects across 9 files; `bun run build:gui` 0; `git diff --check` 0. No fixes needed.
- Desktop caveat unchanged: the original `replaceChild` `NotFoundError` is unreproduced and
  unexplained; the regular Desktop probe has not run.

## Second target reconciliation (registered Auditor, same session)

- Composition tested: `f9dfdd535`, Architect's merge of main `0e5a4957d` (completed-task
  Auditor boundary repair) into `c86fd1350`. `git diff c86fd1350..f9dfdd535` touches only
  `src/runner/roles.ts` and `src/runner/roles.test.ts`; renderer, tests in review scope and
  GUI code unchanged, so the renderer suite and GUI build from `f3f7afede` were not rerun.
- Checks (direct exit codes): `bun test --timeout 120000 src/runner/roles.test.ts` 0,
  2 pass / 0 fail / 46 expects; `bun run verify` 0; `git diff --check` 0.
- Desktop caveat unchanged: the original `replaceChild` `NotFoundError` is unreproduced and
  unexplained; the regular Desktop probe has not run.
