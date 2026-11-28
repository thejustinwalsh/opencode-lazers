# LZ-291 trajectory retrospective

## Result

LZ-291 was accepted and integrated. The task ran from `READY` at
`1795886549880` to recorded integration at `1795898997411`: **3 h 27 m 27.531 s**
elapsed. Its accepted artifact was `df944f3e3a4f14f6e8c73208839b2e3c2a23cedd`;
the integrated tree is `1d013624f632c342986f7af8f0b623fc3b527d4f`.
Evidence scope: task `699f8a6d-79ae-4715-b613-7b58c6a76a45`, plan
`70abd331-dc4e-4995-a93e-7f6e4bbae185`, attempt
`7cff9173-9a57-4639-aa89-0324d950dddc`, and the worker session named below.

The task stayed within the UI boundary: consume the already-integrated review
RPCs and native streams; leave shared backend and producer work to their
existing tasks. The final product label is **Changes**. Native OpenCode Review,
`/lz-review`, internal identifiers, and **Mark reviewed** remain intact.

## Disjoint timeline

All local times are **America/Detroit** (EST, UTC−5). Each Unix range is
half-open `[start,end)`, directly abuts the next, and has its own elapsed
duration. Worker coverage below means observed assistant-message spans
(including tool execution): the union of native `created`→`completed` spans,
not inference-only model time or exclusive labor.

| Unix milliseconds               | Detroit                   |     Duration | Observed work and outcome                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------- | ------------------------- | -----------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[1795886549880,1795894110366)` | 12:22:29.880–14:28:30.366 | 02:06:00.486 | Initial UI implementation. **Assistant-message span coverage: 02:05:36.177** across 505 messages; 729 tool parts, 18 failed. `b0100a343` committed at 14:28:03, changing 61 files.                                                                                                                                                                             |
| `[1795894110366,1795894264355)` | 14:28:30.366–14:31:04.355 | 00:02:33.989 | Attempt-level verification and acceptance. `quality`, UI tests, GUI/server builds, and Fallow audit all passed.                                                                                                                                                                                                                                                |
| `[1795894264355,1795894925672)` | 14:31:04.355–14:42:05.672 | 00:11:01.317 | Plan checks ran 14:31:04.470–14:32:32.638 and passed. No worker assistant-message spans are recorded in this band; the remaining 00:09:33.149 has no task-scoped coordinator measurement. At 14:42:05, Architect review reopened the accepted artifact for two choice/ownership defects.                                                                       |
| `[1795894925672,1795896108184)` | 14:42:05.672–15:01:48.184 | 00:19:42.512 | First repair: prevent a `Since` self-pair and reject late `markReviewed` results after task changes. **Assistant-message span coverage: 00:19:39.620** across 41 messages and 74 tool parts; no failed tool parts. `08f9f2843` committed at 15:01:30.                                                                                                          |
| `[1795896108184,1795896398687)` | 15:01:48.184–15:06:38.687 | 00:04:50.503 | Attempt checks and acceptance, then plan checks through 15:06:13.967; all passed. The **Changes** naming decision had been recorded as a scope amendment at 14:44:27 during the preceding repair. The next worker input arrived at 15:06:38.687.                                                                                                               |
| `[1795896398687,1795896826232)` | 15:06:38.687–15:13:46.232 | 00:07:07.545 | Apply the authorized product-name change to labels, actions, design guidance, and tests. **Assistant-message span coverage: 00:07:04.984** across 18 messages and 57 tool parts; one failed tool part. `63af9bfb3` committed at 15:13:17.                                                                                                                      |
| `[1795896826232,1795897526034)` | 15:13:46.232–15:25:26.034 | 00:11:39.802 | Attempt checks and acceptance, then plan checks through 15:18:42.724; all passed. The remaining 00:06:43.310 has no task-scoped coordinator measurement. Independent review then found an active-attempt navigation case.                                                                                                                                      |
| `[1795897526034,1795898602317)` | 15:25:26.034–15:43:22.317 | 00:17:56.283 | Route running/verifying attempts without artifacts to **Live**, preserving exact attempt, path, project, and session context in Radar and Trajectory. **Assistant-message span coverage: 00:17:53.299** across 60 messages and 164 tool parts; no failed tool parts. `df944f3e3` committed at 15:42:50.                                                        |
| `[1795898602317,1795898880507)` | 15:43:22.317–15:48:00.507 | 00:04:38.190 | Worker stopped; the runtime requested a scope decision at 15:43:22.583. The four exact stream-field paths were recorded as authorized at 15:44:54.965. Final attempt checks ran 15:45:24.689–15:47:55.680 and passed; the artifact was accepted at 15:48:00. `8e1186222` composed the Live-navigation change at 15:46:42; `1d013624f` was created at 15:47:54. |
| `[1795898880507,1795898997411)` | 15:48:00.507–15:49:57.411 | 00:01:56.904 | Final plan-level checks passed through 15:49:28.514; runtime integration was recorded at 15:49:57.411.                                                                                                                                                                                                                                                         |

The worker's native session (`ses_9e66923716ea458c92572ebd26280e1c`) contains
624 assistant messages on `openai/gpt-6-luna/max`. The union of their
`created`→`completed` spans is **02:50:14.080**. The union of native
`firstToken`→`streamed` windows is **02:07:58.201** of response-stream
wall-clock coverage; these are not model-compute durations. The task-scoped call
records have 1,024 complete tool intervals whose union is **00:21:23.557**.
That entire tool interval union lies within assistant-message spans, and
**00:00:19.060** also overlaps response-stream windows. These are overlapping
wall-clock measures and must not be added.

From the first assistant span (`1795886556987`) to the last
(`1795898601638`) is 03:20:44.651; the remaining 00:30:30.571 is not covered by
assistant-message spans. It includes task/check/review boundaries and uncovered
time; these records do not measure coordinator labor. The 9 recovery-labeled
gap markers are points, not evidence of inactivity. Missing stored host-session
rows likewise do not establish native inactivity.

## Defects, scope changes, and repairs

| Event                   | Evidence and disposition                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Initial implementation  | `b0100a343` added the existing-RPC structural consumer, keyed/bounded loading, source and revision handling, renderer recovery, and navigation. Its 61-file / 3,939-addition first pass had substantial review surface.                                                                                                                                                      |
| Retained-choice defects | Architect’s task advice `review291-delivered-choice-races-20261128-v1` at 14:42 identified that `Since` choices could resolve the saved view as its own latest head, and that an asynchronous `markReviewed` response could update another task after a switch. Both were repaired and tested in `08f9f2843`; these were implementation defects.                             |
| Product naming          | Initial advice required **Review**. The later explicit user decision changed the product label to **Changes** at 14:44:27; it did not rename native OpenCode Review. The worker applied it in `63af9bfb3`. This was an authorized scope change, not a worker defect.                                                                                                         |
| Active navigation       | Independent review found that an active worker with no artifact could be sent to an unavailable artifact comparison. `df944f3e3` routes that state to **Live** and preserves the native attempt context. The integration review found no remaining blocking issue.                                                                                                           |
| Protected stream fields | The final repair touched `src/streams/sources/radar-ref.ts`, `radar.ts`, `trajectory-ref.ts`, and `trajectory.ts` to expose the existing artifact field. The task log records the scope decision after the worker commit and before final acceptance; the integration review records those exact paths as reviewed and authorized. The event ordering is not backdated here. |

Architect task advice revisions also include the initial label/scope note
(`final-review-label-and-driver-ci-ownership-…`, 12:26:37). The task-specific
advice records and worker-session messages were correlated without paging the
unrelated Architect transcript. The task-scoped Architect-input table contains
no recorded input pointers, so coordinator activity is reported only where
transitions, checks, and advice timestamps provide evidence.

## Verification and integration

All **40** task check receipts passed: four rounds of five attempt-level checks
and five plan-level checks. The attempt UI suites grew from 121 to 126 to 127
tests and then held at 127, with no failures. The check intervals do not overlap;
their union is 10:22.643. Repeated Fallow audits account for 9:41.034 of that
time. This is measured check time, not coordinator time.

The composed-candidate review recorded:

- `bun run verify`: passed; 1,493 files typechecked, with non-failing lint
  warnings.
- UI/navigation/source-stream/frame regressions: 171 passed, 0 failed, 682
  assertions across 33 files.
- GUI and server builds, `git diff --check`, and runtime task/combined checks:
  passed.
- The regular Desktop walkthrough showed retained LZ-291 as **Changes /
  Comparison Attempt** (79 files) and active LZ-297 as **Live** (0 files).
  No review-baseline, task, or settings mutation was made during that
  walkthrough.

See [the integration review](lz-291-integration-20261128.md) for the complete
check list and walkthrough qualifications.

## Slow measured steps and tool failures

The call intervals below come from `native_tool_call_display.called_at` and
`completed_at`, scoped to this project, worker session, and attempt. The worker
route was `openai/gpt-6-luna/max`; check receipts are runner executions, not
model calls. The table lists the ten longest recorded tool-call spans and check
receipts. Durations are individual intervals and are not added to the
assistant-span coverage above.

| Exact call/check ID                     | Phase          | Tool / model or runner check        | Detroit interval          |     Duration | Outcome   |
| --------------------------------------- | -------------- | ----------------------------------- | ------------------------- | -----------: | --------- |
| `call_1990835758a44e9589d57a465d5e443c` | Initial        | `shell` / `openai/gpt-6-luna/max`   | 13:39:32.473–13:41:32.491 | 00:02:00.018 | Succeeded |
| `call_fdee3bf3007d446cacbe20a565952dee` | Initial        | `execute` / `openai/gpt-6-luna/max` | 14:25:16.281–14:26:58.037 | 00:01:41.756 | Succeeded |
| `call_644d68921f304951a133acefd7c4ed55` | Initial        | `execute` / `openai/gpt-6-luna/max` | 14:19:43.532–14:21:13.686 | 00:01:30.154 | Succeeded |
| `call_379651dac5a54fd887fad1762bf2e3a2` | Initial        | `execute` / `openai/gpt-6-luna/max` | 14:22:52.872–14:24:21.964 | 00:01:29.092 | Succeeded |
| `call_f8f92fa5ea7c4384a18da778348524bb` | Changes naming | `execute` / `openai/gpt-6-luna/max` | 15:11:04.292–15:12:33.269 | 00:01:28.977 | Succeeded |
| `call_4e33128e5e514fc7af5bc1ea5917c62a` | Choice repair  | `execute` / `openai/gpt-6-luna/max` | 14:56:28.692–14:57:57.442 | 00:01:28.750 | Succeeded |
| `fallow-audit` / attempt                | Initial        | Runner check / no model route       | 14:29:15.692–14:30:30.966 | 00:01:15.274 | Passed    |
| `fallow-audit` / attempt                | Changes naming | Runner check / no model route       | 15:15:55.236–15:17:09.716 | 00:01:14.480 | Passed    |
| `fallow-audit` / plan                   | Changes naming | Runner check / no model route       | 15:17:29.234–15:18:42.724 | 00:01:13.490 | Passed    |
| `fallow-audit` / plan                   | Initial        | Runner check / no model route       | 14:31:19.497–14:32:32.638 | 00:01:13.141 | Passed    |

The task-scoped tool rows record **19 failed parts**: 11 `patch` calls whose
expected source context was missing (10 during initial implementation, one
during Changes naming); 7 `read` calls for absent files; and 1 `grep` call with
nonexistent search paths. The patch mismatches named
`src/code-review/ui/adapters/structural.ts` (twice),
`src/code-review/ui/loading/bounded.ts`,
`src/code-review/ui/loading/navigation.test.ts`,
`src/code-review/ui/panel.tsx` (twice),
`src/code-review/ui/routing.test.ts`,
`src/code-review/ui/session.ts`,
`src/code-review/ui/transport.ts`,
`src/radar/monitor-view.tsx`, and `src/tasks/panel.tsx`.
The missing-file reads were `src/tasks/links.test.ts` (three calls),
`src/streams/manager.ts`, `src/streams/stream.ts`,
`src/code-review/ui/renderer/highlighter.test.ts`, and
`src/code-review/ui/loading/retained-choices.test.ts`. The failed grep named
`src/tasks`, `src/trajectory-panel`, `src/radar`, and `src/gui.tsx` as paths that
did not exist.

Recovery is evidenced at artifact level: work continued through accepted commits
and all 40 task check receipts passed. The failure rows do not establish a
one-to-one retry for each error. No token or cost effect is inferred from the
failed calls.

## Measured usage and limits

The 624 native assistant messages reported these per-message fields on the same
model route:

| Native field  | Summed value |
| ------------- | -----------: |
| `input`       |    1,745,666 |
| `output`      |      124,346 |
| `reasoning`   |      243,287 |
| `cache.read`  |   93,000,832 |
| `cache.write` |            0 |

The native token type names these fields but does not establish whether
`reasoning` is disjoint from `output`, or how `input` relates to cache counts.
Therefore no unique-token total is computed from them. The runner separately
records `token_count = 96,500,233`; it is a source-specific scalar and is neither
added to nor reconciled with those fields. Its recorded tool count is 1,060;
the native message transcript has 1,024 tool parts, and the scoped call-display
table has 1,060 rows, 1,024 with both timing endpoints. These source-specific
counts are not reconciled. The model returned no assistant errors.

The managed-usage read was unavailable for this exact task/session, and the
read-only store contains no usage facts or attribution boundaries for the worker
session. Native message cost fields sum to $0, but that is not a market-price
estimate or a bill. **Independent cost and managed-capture coverage are
unknown.**

## Separate later session-delivery evidence

This bounded 21:xx observation is outside LZ-291's recorded timeline and is not
used to date the onset of a defect, explain LZ-291's elapsed time, or revise its
worker/coordinator attribution:

- Native `session.get` / `session.active` reads showed LZ-297
  (`ses_21da90ab8b864bc7890b371a12998d8b`), LZ-289
  (`ses_8dd3dbffba0143c285bfa2f620de7dc2`), and the retrospective session
  (`ses_ddc324e96ffesAk1hXnOFnQOAR`) running in the same canonical project.
  Their `host_session_state` rows were absent; the three corresponding dirty
  entries (retry attempts 3, 5, and 7) failed with
  `No live LAZERS location can provide native capabilities`.
- The existing isolated reproduction
  (`.cache/driver/repro-radar-source-lifetime.ts`) exercises the real
  `acquireCore` and `startHostSessionFold` against a temporary fixture. It
  confirms that two generation leases share a fold retaining the creator's
  source: after release, one provider remains on the new core, but resync still
  calls the released source and materializes no row. The reproduction was read,
  not rerun.
- The bounded source review in
  [the LZ-300 plan](../../.agents/plans/radar-session-delivery-20261128.md)
  identifies the same first-lease capture pattern for transcript-meta's message
  client and event context. No separate transcript-meta reproduction is claimed.

LZ-300 owns that repair; this retrospective makes no changes to it. This evidence
shows why absent stored rows or stale status labels cannot establish native
inactivity. It does not establish when this lifetime defect began or that it
affected LZ-291's historical worker session.

## Proportional improvements

1. Put retained-choice freshness and cross-task async ownership in the initial
   interaction examples. Those two cases escaped the broad first pass and caused
   the first reopen; the fixes added focused regression tests.
2. Align the initial task advice with the latest user-facing product name.
   **Review → Changes** was an explicit user decision, not rework attributable
   to the worker.
3. Include “active attempt, no retained artifact” in navigation examples. That
   would have exposed the Live-vs-Attempt case before the third review cycle.
4. Make the exact protected stream-field exception easy to record when it is
   discovered. Here it was recorded after the final worker commit, adding a
   short scope-decision tail without changing the repair itself.
5. Reuse passed check receipts across attempt and plan scopes when they refer to
   the same immutable artifact; rerun changed-surface tests after edits. This
   targets repeated validation time without adding a gate.

The first turn also contains 18 failed tool parts, and the naming turn one.
Those are visible exploration/patching friction, but the evidence does not
support treating them as the primary cause of elapsed time. No additional
workflow constraint is warranted by this retrospective.
