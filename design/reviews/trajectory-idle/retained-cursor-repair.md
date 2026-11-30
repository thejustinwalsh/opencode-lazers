# LZ-313 retained candidate repair

Direct Auditor session: `ses_20261130lz313retainedcursor`.
Checkout: `review-lz313-retained-cursor-repair`.
Original task: `ca94f624-86fe-4da8-8f03-4e2d2f329993`.
Original attempt: `09af99e6-cc2c-4f8e-abf1-581bd8070090`.

This repairs the retained `3e824a6d56bdc0106b6c8015a5865eb898ba81b3`
candidate in its native-created review checkout. It does not replace the task,
attempt or worker, change their state, rewrite failed receipts, or integrate main.
Architect owns external retained verification and integration.

## Source findings and decisions

| Finding                                 | Common cause                                                                                                                         | Owning repair                                                                                                                                                                                        |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| JSX hash scanning never advances        | TypeScript reports a zero-width `PrivateIdentifier` for standalone JSX `#`                                                           | Exact scanner guard and both regression bodies from `1b72abd6` (original `c8889fb3`). Both tests live in the existing discovery test file, avoiding a new file outside the permitted creation paths. |
| Typed/default event bindings are missed | Existing lexical helper does not carry named return types/default constants into the method body scope                               | Exact helper repair and two regressions from `77f6753c`; no new scanner or producer registry.                                                                                                        |
| Four existing events lack labels        | Source-discovery now completes and exposes existing label omissions                                                                  | Reuse the four labels from `3b37505a`; unrelated later labels/producers are not imported.                                                                                                            |
| Valid tail cursor throws                | `source.ts`/`windowing/fill.ts` deliberately backfill a short start window; `tools.ts` incorrectly requires its marker at index zero | Find the marker in the returned frame, reject its absence, and discard everything through it. Do not change shared anchor semantics.                                                                 |
| Browser bundle entry reported unused    | Vite entry supplied as a repository-relative string, invisible to module dependency analysis                                         | Module-relative `new URL` at the actual consumer; preserve and execute the live entry.                                                                                                               |
| Panel data composition grew             | Frame-event merging and metadata composition occupy the same memo body                                                               | Keep both in the existing owner; resolve the session once and replace decorate/sort/undecorate arrays with stable `Array.sort`. No cache or resource owner.                                          |

The cursor calculation uses the existing exact frame counts:

```text
discarded = indexOf(marker) + 1
before = frame.before + discarded
remaining = frame.rows after marker
total = before + remaining.length + frame.after
page = floor(before / limit) + 1
```

The requested forward window still reserves marker + page + lookahead.
Backfill only occurs when that forward window is short, so trimming it does not
lose a forward row or change the existing `hasMore`/`nextCursor` rule.
Stream close and lease release remain in their existing `finally` blocks.

The new real-source tool regression inserts seven deliberately unordered facts,
including equal timestamps and equal sort keys. It checks the head and every
cursor position for limits 1, 2, 3, 7 and 8: full/short/empty tails, exact page and
total, both ordering tiebreakers, no marker repeats/skips, next cursor/hasMore,
missing and out-of-attempt cursors, private detail exclusion and released pools.

## Commands and observations

All commands ran in this isolated checkout. No home configuration, SDK install,
environment override or root bundle activation was needed. System Chrome at
`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` is required by the
existing file-only browser probe. No listening project server was started.

| Exact command                                                                                                                                                         | Observed result                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bun test --timeout 120000 src/trajectory/tools.test.ts --test-name-pattern 'one window and a continue marker'`                                                       | **Red:** 0 pass, 1 fail, 2 filtered, 5 assertions; `Invalid trajectory cursor`, 722 ms.                                                                                                                            |
| `bun test --timeout 120000 src/trajectory/tools.test.ts test/trajectory-panel/event-discovery/`                                                                       | Pass: 12 tests, 29 assertions, 3 files, 1.28 s, after scanner/helper/cursor repairs.                                                                                                                               |
| `bun test --timeout 120000 test/trajectory-panel/event-names.test.ts`                                                                                                 | **Red:** 4 pass, 1 fail, 95 assertions; the four missing target/home/scope labels listed above, 305 ms.                                                                                                            |
| `bun test --timeout 120000 src/trajectory/tools.test.ts test/trajectory-panel/event-discovery/ test/trajectory-panel/event-names.test.ts`                             | Pass twice: 18 tests, 707 assertions; first 4 files/7.06 s, final 3 files/6.38 s after consolidating the token regression in the existing discovery file.                                                          |
| `bun test --timeout 120000 test/trajectory-panel/ src/trajectory/ src/streams/`                                                                                       | Pass: **324 tests, 5,204 assertions, 47 files, 24.88 s**. No preload, filter, exclusion or skip. No unchanged hung broad run was repeated.                                                                         |
| `bun test --timeout 120000 ./test/trajectory-idle/`                                                                                                                   | Pass twice: **13 tests, 20,071 assertions, 3 files**, 306 ms and 273 ms. Includes the existing browser-conditions Solid reactivity child probe.                                                                    |
| `bun test/trajectory-idle/browser-probe.ts`                                                                                                                           | Pass twice, both exact iframe widths 360/1280. Body widths remain 360/1280; idle band 1 before/after and 0 in the active intermediate frame. Tool hits, keyboard selection, zoom and selected-time anchoring pass. |
| `bun run verify && git diff --check`                                                                                                                                  | Exit 0: formatting/lint autofix, both read policies, typecheck (1,699 files) and whitespace check pass. Existing lint warnings remain; no lint errors. One owned test file formatted.                              |
| `bun run build:gui`                                                                                                                                                   | Exit 0: 1,238 modules, 1.71 s; isolated GUI bundle evaluates without a renderer process global. Existing Vite `inlineDynamicImports` deprecation warning.                                                          |
| `bun check`                                                                                                                                                           | Exit 0 after the final optional-value guard refinement: 1,699 files, 422.18 ms.                                                                                                                                    |
| `bun fmt src/trajectory-panel/panel-state.ts src/trajectory/tools.ts src/trajectory/tools.test.ts test/trajectory-panel/event-discovery/recorded-transitions.test.ts` | Exit 0: 4 unchanged.                                                                                                                                                                                               |
| `git diff --check`                                                                                                                                                    | Exit 0 at each explicit run, including after final source/test refinements.                                                                                                                                        |

The broad check preceded the behavior-equivalent optional-value guard and token
test consolidation. The final focused tests, idle tests, production-panel browser
probe, typecheck and whitespace check cover those refinements. External retained
verification will independently run the final committed candidate.

Captured local logs are under
`/private/var/folders/tr/3_qw264x55z9g8391dqb7tb40000gn/T/opencode/`:
`lz313-cursor-red.log`, `lz313-focused.log`, `lz313-event-label-red.log`,
`lz313-focused-final.log`, `lz313-regressions.log`,
`lz313-feature-tests.log`, `lz313-browser-probe.log`,
`lz313-gui-build.log`, `lz313-diff-check.log`. The final targeted reruns and
full verification output are also in this session's tool results.
These are local execution logs, not runtime acceptance receipts.

## Durable audit investigation

Read the original task baseline
`b9b3199a-ec9c-4956-8e59-267726955bc0` and the existing attempt's
`fallow-audit-4ab665dab22c43ae262c0c699df82d6ab396abef.json` receipt.
That receipt reports one error (unused browser entry), two warnings (browser
fixture and grown panel memo), and 18 inherited findings. The retained snapshot
has no separately named `3e824a6d` audit receipt; the preserved prior receipt was
read rather than replaced or relabelled.

New durable reports, all explicitly associated with the original task and this
review checkout/session, without creating an attempt:

| Phase                  | Run ID                                 |
| ---------------------- | -------------------------------------- |
| Before                 | `ae46496a-9995-46c9-8f11-ec1a8d327cea` |
| Intermediate follow-up | `ecdd8b84-5d40-432d-a796-c66b03c7b7bf` |
| Final follow-up        | `fe8e3e13-679e-4c6c-8d12-42a889e48d00` |

The final report no longer flags the browser entry as unused. Whole-project dead
code issues return from 24 to the inherited 23; duplication remains 24 lines.
Panel `data` drops from CC46/cognitive36/estimated CRAP503.1 to
CC35/cognitive27/CRAP299.6, below the original task baseline
CC42/cognitive35/CRAP423. Finding dispositions record the reachability repair and
the reduction of the task's complexity growth.

Remaining estimates are not suppressed or treated as gates:

- The seven-line browser fixture callback has CC5/cognitive4, estimated CRAP30.
  The analyzer assumes no coverage; the real browser probe executes both modes.
- The 27-line window merge has CC13/cognitive9, estimated CRAP49.5. Keep its
  precedence rules together rather than split it solely for a static estimate;
  refreshed production-panel probes exercise it.
- Older panel/read complexity remains outside this bounded correctness repair.
  No whole-repository score improvement or clean audit is claimed.

## Limits and preserved behavior

All proven-idle/unknown/active exclusions, Unix times, inverse axis, hits, zoom,
viewport and host-boundary regressions remain. The conservative coverage limits
in [the feature report](README.md#remaining-limits) are unchanged.

No shared windowing source, acquisition loop, pager/store, runtime state machine,
original attempt checkout/receipts, protected source, user setting, service or
Desktop window was changed. The GUI build was isolated and not activated.
The native-returned review checkout remains available for Architect review.
