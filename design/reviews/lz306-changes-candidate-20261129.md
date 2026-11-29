# LZ-306 Changes candidate, 2026-11-29

Takeover checkout `ecb081ce` (detached HEAD), attempt `9ffa9743`. Not submitted, reloaded or integrated; the
runner, plan state and native sessions were not touched. Status and integration belong to Root and the Architect.

## Commits

Signed, configured identity. Inherited feature work: `47932745a`, `0c7542287`, `17146dc12`, `df191d563`.

| Commit      | Content                                                                       |
| ----------- | ----------------------------------------------------------------------------- |
| `566d267c4` | Streams: `keyset: "disjoint-non-null"`, separate indexed seeks, with its test |
| `f6b3b9c1e` | Merge of main `8981c6858`                                                     |
| `a4fecf16e` | Untargeted landings from `task_events`; they outlive their plan node          |
| `e529019ff` | Live paging, baseline location, wheel paging, assembled control tests         |
| `326b045cf` | Manual array paging removed (`paging.ts` had no caller but its test)          |
| `e3aa0abce` | Merge of main `600ab089c`                                                     |

The six uncommitted takeover files are kept exactly on `wip/lz306-takeover-transition-index` (`4f00d7a18`).

## Landing history

```text
runner_transitions ─► task_events (TASK_INTEGRATION_RECORDED, kept when the plan node goes)
                          │ partial index task_events_retained_landing(project, task, time, id)
code_review_integrations ─┴─► codeReview.integrations: MERGE (UNION ALL), window of 50 ─► Changes
```

**Re-derivation of advice v5.** Its contract holds: no landing is omitted, stable ids and order, `uncertain` stays
uncertain, bounded SQL, no new authority. Its mechanism (a `runner_transitions` index and a source that reads that
table) is replaced. The counterexample was `refreshTransition` deleting a landing with its plan node; the fix is
there. No production code deletes plan nodes, and SQLite refuses to delete one that has attempts.

| Choice                                               | Effect                                                                                                                                 |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| A landing stays in `task_events` without its node    | The Tasks/Trajectory timeline can also show that landing. Other transitions still leave. Deleting the transition still deletes the row |
| `TASK_EVENTS_GENERATION` 1 → 2                       | One paced rewrite at first start restores any landing an older copy dropped. Existing rows stay readable meanwhile                     |
| Index created if absent, module generation unchanged | No table rebuild; an older plugin copy can still open the database                                                                     |
| Integer time in the index                            | SQLite merges indexed reads. The follow-up below also removes unbounded sorting inside timestamp ties                                  |

`src/events/**` is outside the recorded write scope. The scope amendments for `transition-indexes*` are unused.

## Controls

| Defect                                                                                          | Correction                                                                    |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `slideIntegrations` captured once; paging died after a late transport, task or transport switch | `ui/integrations/catalog.ts`: `slide` always acts on the open stream          |
| Since baseline beyond the first window offered no later head                                    | The window seeks to the baseline once; it does not pull the reader back later |
| A list shorter than its box, or already at its edge, emits no scroll event                      | Wheel at an edge pages. A scroll caused by replacing options does not         |

## Verification

| Check                                | Result                                                                                                                            |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `bun run verify && git diff --check` | Pass, rerun on `e3aa0abce`                                                                                                        |
| `consumer-tests`                     | 191 pass at `e529019ff` (2 of those tests went with `paging.ts`)                                                                  |
| `native-stream-tests`                | 192 pass at `e529019ff`                                                                                                           |
| GUI and server builds                | Pass, rerun on `e3aa0abce`; bundle has `get slideIntegrations(){return se.slide}`                                                 |
| Focused files on `e3aa0abce`         | 13 + 22 + 17 pass: assembled controls, windows, retained pages, index, `task-events`, `identity-predicates`, integrations         |
| Other, before the second merge       | `src/code-review/ui` 172; storage, retention, events, upgrade, index and key backfill 99; `src/tasks` + `src/radar` 309; all pass |

`live-controls.test.ts` failed 6 of 6 before the correction and passed three consecutive runs after. It mounts the
real `ReviewControls`, catalog and head selection over the registered transport and database: late transport,
task and transport switch, three-window baseline, pointer, wheel and key, live landing, target/PR change,
uncertain and wrong-target rows, late response, abort, reconnect, lost stream, disposal.

**Not passes:**

- The combined run of `src/events src/tasks src/trajectory src/radar src/retention test/trajectory test/upgrade
src/storage test/code-review` and a later `test/code-review test/trajectory src/trajectory` were interrupted.
- `src/trajectory/tools.test.ts` (continue marker) and `test/trajectory/registered.test.ts` fail with "Invalid
  trajectory cursor"; both failed the same way on an archive of main `8981c6858`.
- `src/streams/client.test.ts` "retained closed stream" failed once in a 368-test process; alone it passed twice.
- `lz-fallow-audit` was not run. Declared suites were not rerun whole after `e3aa0abce`.

## Remaining walkthrough (regular Desktop, after Root activates)

1. A plan with a registered target and no landing: Changes shows branch, base and PR. **Production has no
   registered targets, so a real one is needed for steps 1, 4 and 5.**
2. A task with old landings lists them as uncertain, oldest first.
3. Switch task, then location, with Changes open; page "Actual integration" by key, wheel and scroll bar. happy-dom
   has no layout, so real scroll positions are untested.
4. Review a landed range, land again: the new head appears without reopening. Choose it under Since.
5. Change the target's PR: labels update. Reload the service once with Changes open: same window, one stream.
6. First start: confirm `task-events` reaches ready at generation 2 and landings stay listed.

## Architect follow-up

Main `1903193ba` is composed into this same takeover checkout. Execution scope now includes
`src/events/**`; the direct-transition mechanism in older advice is superseded.

Read-only review found that an indexed seek still sorted every remaining row sharing the cursor's
timestamp before applying its limit. The correction drops equality-fixed ordering terms inside
each disjoint range and limits each input to `limit + offset` before restoring total outer order.
The actual-source regression counts rows evaluated for 100 and 100,000 tied landings in both
directions, including an offset. Temporary ordering of an unbounded legacy range is rejected;
bounded outer ordering and the separate target-membership projection remain permitted.
