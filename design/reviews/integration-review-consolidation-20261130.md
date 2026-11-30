# LZ-305 consolidation: implementation handoff

Head: `562a4500d` in `/Users/tjw/Documents/ChatGPT/opencode-lazers.worktrees/recovery-review-consolidation`
(detached, clean). Root owns the merge with `73288aa8`, conflicts, final combined checks and activation.
Not pushed, merged to main, reloaded or activated. **The broad suites did not pass** (below).

## Commits (signed, configured identity, no attribution)

| Commit      | Content                                                                              |
| ----------- | ------------------------------------------------------------------------------------ |
| `6aa545ba6` | fix(cleanup): stop rechecking worktrees behind a blocked one (2 lines)               |
| `84d6186a8` | refactor(integration): run managed reviews on existing runner systems                |
| `9e172b927` | merge of main at `bbfd9afba`                                                         |
| `562a4500d` | test(integration): plan-workspace landings; original idle cleanup assertion restored |

Base `8c71af828` (`671d3c544` + main) and all earlier history are preserved; nothing was rewritten.

## Source delta

Production = `src`, excluding tests, fixtures and Markdown.

| Measure                                                        | Lines                        |
| -------------------------------------------------------------- | ---------------------------- |
| My commits, production                                         | +1,609 / -2,761 = **-1,152** |
| `src/runner/integration-review` non-test                       | 2,830 -> 1,764 (**-1,066**)  |
| Whole candidate over its main, before (`84107380a..8c71af828`) | +3,406 / -122 = net 3,284    |
| Whole candidate over its main, now (`bbfd9afba..562a4500d`)    | +2,317 / -185 = net 2,132    |

execution 855 -> 542, store 706 -> 391 plus schema 129, worktree 308 -> 0, report 273 -> 97.
Any total taken from `8c71af828..562a4500d` also counts merged main and is not this change.

## Systems reused

| Removed                                               | Now                                                                                                                              |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| SQL effects with fence 0, own observation             | `RuntimeJournal.effect/supersedeEffect`, `EffectReconciliation.reconcileWorktreeEffect`                                          |
| History table, `hasRequest`                           | `RunnerStore.record`; `RunnerStore.command`/`priorCommand` (replay and conflict)                                                 |
| Blocking capacity wait, tool-held round               | `ensureNativeQueued` + new non-blocking `admitNative`; `nativeChildLifecycle` release; `advanceAll` each tick, before plan steps |
| JSON scraped from prose                               | `lz-report-integration-review`, authorized by the calling session                                                                |
| `uncertain`/claimed prompt                            | Session, prompt and path observed by recorded ID                                                                                 |
| finalize, reconcile, exact target head, identity hash | `integrated` reason; participant attempts; baseline and final commit ancestry                                                    |
| 13 states                                             | staged, running, reported, stopped, rejected, superseded, landed                                                                 |

Fixed: F3 effect ownership; F4 reload, dead ends, cleanup of settled reviews and request retry; advice
5-7 attempt identity at landing, cumulative findings/fixes, resume instructions in the prompt; a review
can be staged before its candidate is on the target; plain-UUID session/message IDs. Generation 1 tables
convert on install with their history; the pre-core installer is kept. Review attempts stay separate.

## Completed test results

Focused, named files. Order matters: later runs replaced earlier failures.

| Run                                                                                                                                                                                      | Result                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `bun run verify` after the merge and again before `562a4500d`                                                                                                                            | exit 0 after the merge; the later run printed no type errors |
| 30 named files at `9e172b927`: review, capacity, registered control, upgrade, both consumer suites, target, scope, dependencies, cleanup, machines, delivery, effect recovery and others | 373 pass, **4 fail**                                         |
| The 3 files holding those 4, after the fix in `562a4500d`                                                                                                                                | 36 pass, 0 fail                                              |
| `real-writers.test.ts`, `live-shape.test.ts` (the two consumer suites)                                                                                                                   | in the 30-file run, no failures                              |
| `tool-input.test.ts`, `inspection.test.ts` after their fixes                                                                                                                             | 12 and 13 pass                                               |

Several landing tests use `recordCompletedReview` (real stage/store functions, no Auditor session).
Review rounds themselves are covered by `runtime.test.ts` with the fixture host, not a real one.

## Baseline failures (also fail on main `73288aa8`, run by name on both)

- `architect.test.ts` packaged definition; `planning/server.test.ts` Settings
- `progress/stale-reminder.test.ts` reminder is advice
- `runner/cleanup-convergence.test.ts` external dirty edit
- `runner/runtime-combined.test.ts` reviewed combined merge
- `trajectory/tools.test.ts` "Invalid trajectory cursor"
- `test/runner/recovery.test.ts` both tests

Also failed on an earlier main checkout (by the same comparison): `code-review/contract.test.ts`,
`progress/native.test.ts` (2), `tool-signature.test.ts` (2), `test/trajectory/registered.test.ts` (1).

Fail here, pass on `73288aa8`: `idle-churn.test.ts` (this adds one indexed read per tick; main removed
that fixed bound) and `native.test.ts` guidance wording (not touched here). I expect the merge to clear
both; not verified.

## Interrupted or incomplete tests, and my mistake

- **Mistake:** BSD awk does not support `\S`, so `/private/tmp/lz305-files` was empty. `bun test $(cat ...)`
  then had no file arguments and started the **whole repository suite**. Root killed it (exit 137). It
  produced no usable result; `/private/tmp/lz305-re.log` is partial. I should have checked the list first.
- Preserved: no source or commit was lost. Edits were uncommitted at the time and survived in the tree.
- An earlier intended multi-directory run (`/private/tmp/lz305-broad.log`) finished with **61 failures**. It
  ran before later fixes and while files changed. I reran affected files by name, not the whole run, and
  did not reconcile every entry.
- `audit/history.test.ts` and `test/models-chart` failed in that run and passed when run alone; cause unknown.
- No full suite, build, GUI check or combined run exists for `562a4500d`.

## Not observed live

- A real Auditor session, report tool call, permission prompt or real `nativeChildLifecycle` release.
- Service restart/reload in the middle of a round; tests simulate crash points in one process.
- Architect notice delivery for `integration-review`, and Architect contact pause.
- Generation 1 conversion on a real database (synthetic rows only; review measured none live).
- Native worktree creation, location retirement and cleanup of a review on the real host.

## Smallest remaining issues

1. Merge with `73288aa8` is Root's: expect overlap in `runtime.ts`, outcome and trajectory files.
2. `IntegrationReviewStore`'s constructor also installs the schema, as sibling stores do, so directly opened
   repositories work. The review advised fixture setup only. Startup still installs first.
3. Superseding on landing follows the review's own plan; a cross-plan batch does not touch other plans' reviews.
4. `6aa545ba6` changes general cleanup retry: only the first blocked worktree decides whether cleanup is due.
   It fixed a test where more than one owned worktree exists; review it on its own.
5. Superseding a cancelled plan's review, and `reject`, interrupt a busy Auditor session.
6. `runtime-cleanup.test.ts` and `target.test.ts` keep candidate-era edits beyond this change.
7. **Unrelated, for driver review:** the disposed-follower Start change came with the candidate
   (`d23e5ca63`): `assertManualStartActive`/`createManualStartPlan` in `runtime.ts` and
   `runtime-start-routes.test.ts`. I kept it unchanged; it is not separated.

## Scratch cleanup

`/private/tmp/lz305-base` was mine (created with `git worktree add`, against the workspace rule; it should
have come from the native API). Before removal: in native inventory, detached at `73288aa8`, contained in
main, clean, no process or session in it. I unlinked its `node_modules` symlink, then called native
`worktree.remove` with `force: false`. Exit 0; directory, native entry and Git registration are gone, and the
shared `node_modules` is intact. Logs and scripts under `/private/tmp/lz305-*` and `/private/tmp/mine*` remain.
