# Exact assembled diagnostic — failed, complete failure inventory

Source commit: `e59a21d0b3224c178a3fcff7b4f1cb0feced29d7`.
Assigned checkout remains `af23b448-e46f-4fb3-994c-809ce2d21c07`.

```sh
bun test --timeout 120000
```

Started **2026-12-01 01:44:15 UTC**, ended **02:23:43 UTC**, exit **1**:
**5,010 passed, 6 skipped, 70 failed, 2 errors**, 107,728 assertions,
5,086 tests across 744 files. No concurrent whole-suite diagnostic was launched.
This was the exact authored command, without a filter, reporter override or
additional deadline. It completed, rather than being cancelled.

Lossless combined stdout/stderr and command/HEAD/UTC/exit metadata are retained
under the assigned checkout's ignored directory:

```text
.cache/assembled-e59a21d0.RHVtIL/
  output.log       121,667 bytes, mode 0600
  metadata.txt         291 bytes, mode 0600
  failures.txt       9,471 bytes, mode 0600
```

The shell used `umask 077`, direct file redirection, captured `$?`, and returned
the same exit status after writing metadata and the failure index. No output
was silently discarded. `failures.txt` retains file/name pairs; `output.log`
retains full errors/stacks, including both unhandled errors.

The preceding runtime run at `45acd087c` completed at 01:24:25 UTC with
5,003 passed, 6 skipped, 77 failed and 2 errors. Neither it nor the earlier
4,999/80/2 result is replaced by a narrower passing run. The repaired direct-tool,
pin-inventory, scheduling, exact publication, GC and native-provider cases passed
in this new full run. The remaining managed-usage UUID rendering mismatch awaits
the separately reviewed LZ-319 production composition.

## Failure inventory

### `src/tool-signature.test.ts` — 1

- the rendered signatures no longer carry the uuid regex

### `src/tasks/read.test.ts` — 6

- unplanned detail is encodable by the native JSON RPC boundary
- task advice is explicit without legacy attachments and shared by planned and unplanned reads
- get, history and exact classification revisions agree
- direct detail preserves the disposition of a retired task
- the task read carries the model and a compact summary for the latest attempt only
- source plan provenance survives storage and task reads without inventing it for standalone tasks

### `src/automata/panel.dom.test.ts` — 1

- artifact action failures are visible and an absent server binding fails closed

### `src/runner/runtime-task-persona.test.ts` — 1

- manual Start inherits native fallback without storing it as an explicit plan selection

### `src/runner/runtime-takeover.test.ts` — 2

- a task past an hour of worker time is looked at once: one notice, one status request, the worker untouched
- takeover: a plan reassigned while its first Architect is still live tells the new owner once

### `src/runner/adopted-descendant.test.ts` — 26

- failed/READY task adopts only after fresh checks, including receipt recovery
- pre-LZ207 adoption fingerprints reuse checks through reopen and cleanup without replay
- adoption input fingerprints are versioned: new rows are v2, stored v1 rows still verify, v2 survives a commit rewrite
- accepted task with blocked combined check adopts a descendant without rewriting acceptance or landing receipts
- adoption scope uses the latest reviewed integration baseline, not intervening accepted work
- adoption verifies reviewed main with independent work without widening worker scope
- adoption still rejects protected-path changes in the original worker artifact
- revoking a mistaken supplemental scope restores adoption without changing the task or history
- supplemental scope cannot be revoked during a writer or an active adoption
- restart recovers the task check receipt cut without replaying checks
- restart recovers the combined check receipt cut without replaying checks
- only active worker reservations with conflicting write scopes block adoption
- irrelevant environment churn is ignored while check inputs and operation evidence stay isolated
- changed verification command input invalidates completed adoption receipts
- owner-session loss after verification is replaced by a fresh Architect and acceptance still publishes
- candidate index changes during combined verification invalidate publication
- dirty candidates, wrong bindings, foreign owners, and worker controls fail closed
- active adoption scopes are reserved transactionally across plans
- a worker activated after the final idle observation still fences adoption publication
- cancellation during a fresh check fences acceptance and cleans the settled adoption workspace
- cancellation during combined checks prevents acceptance and cleans settled adoption workspaces
- timed-out adoption checks hold without repair, new worker turns, or acceptance
- cancel during worker observation does not create a candidate worktree or publish acceptance
- successful mutating checks retain their result and require authorized candidate repair
- an adoption check whose run never reported is run again and the adoption is accepted
- a cancelled sibling without an artifact does not block descendant adoption

### `src/runner/plan-paging.test.ts` — 5

- plans() and planHeads() return plan 1,001 and every plan after it
- a walk reads only what its caller uses: heads read ids, not bodies
- the project-wide full view pages: a cursor in, a page out, the same content across pages
- a full-view call holds one page of bodies, where the old call read every plan
- the compact project list reads no plan body, keeps every row and order, and marks more plans

### `src/runner/runtime-worker-observation.test.ts` — 1

- the plan machine refuses accepted plan + retry with its state and options

### `src/runner/transition-reads.test.ts` — 1

- the adoption baseline is the newest qualifying integration, found without reading the project's events

### `src/runner/architect-reads.test.ts` — 5

- a checkpoint and a renewal cover every input; a renewal pages the checkpoint ids once and lists no inputs
- a user input the checkpoint does not cover blocks the renewal
- checkpoint ids altered with the same count are detected, repaired and the renewal continues
- a checkpoint whose stored count disagrees with its rows is repaired instead of stopping renewal
- a checkpoint whose summary matches its rows records no repair

### `src/runner/runtime-combined.test.ts` — 3

- a newer partial result carries all prior reviewable artifacts while a third worker remains active
- legacy partial notices for distinct tasks cannot silently replace one another
- reviewed combined merge removes only owned Git worktrees and preserves foreign work

### `src/runner/test-hang-guard.test.ts` — 1

- the package test script and the standing guidance carry the same guarded command

### `src/runner/identity-predicates.test.ts` — 1

- no statement filters or joins a history table on a text id

### `src/code-review/contract.test.ts` — 1

- shared review consumer RPC contracts publish the agreed operation names

### `src/planning/server.test.ts` — 1

- Settings choose the external model and the slicer

### `src/models/agent-routing.test.ts` — 1

- settings carry the four agents beside the personas, with their own layers

### `test/streams/gui.test.tsx` — 1

- an initially unavailable RPC reopens on resync without duplicating an in-flight retry

### `test/runner/recovery.test.ts` — 5

- fresh processes recover accepted session/prompt effects without replay
- scope instruction intent survives process death before and after native keyed delivery
- uncertain dispatch stays blocked and a crashed verifier is superseded without repeating its effect
- durable outbox survives process death before/after host delivery without duplicate notices
- a crash after native admission neither repeats the notice nor loses its delivery

### `test/models-chart/model-chart.test.ts` — 7

- the plot is an SVG: a group of focusable points, a frame, ticks, titles and a legend row
- a frontier of one point draws no line
- a wide spread of token counts switches x to a log scale and says so in the title
- a projection's observed cost is its own ring and whisker, named by its basis
- a cost range is drawn as a whisker with the mark inside it, never at the low end
- an empty plot says what is missing and offers the next step
- the ranking draws one focusable row per model, with rings, a halo and a score column

## Standalone errors and skips

Both unhandled errors are `SQLiteError: no such table: runner_nodes`, from
`adopted-descendant.test.ts:528` through `strand`, after the two restart tests
hit their explicit 15-second test deadlines and cleanup removed their databases.
They remain errors, not mere timeout noise.

All six skips were explicitly reported: Cargo's default toolchain was unavailable
and the npm fixture's offline cache lacked its packages, once each in
`runtime-profile.test.ts`, `profile-proof.test.ts` and
`retained-verification/profile-fixtures.test.ts`. No SDK/toolchain was installed,
no home configuration was changed and no external provider access was used to
remove these gaps. A version banner is not evidence those profile checks ran.

## Grounded routing; no waiver

- Task-read and process-recovery failures access absent
  `runner_integration_reviews`; their fixture bootstraps need the existing
  required installer, not a production absent-table catch.
- The eleven plan-paging/architect-read/transition-read failures use positional
  inserts against `runner_plans`, which now has eleven columns instead of ten.
- Adoption's fixture removes `session.turn` on non-message reads
  (`adopted-descendant.test.ts:186-191`), unlike the current central runtime
  fixture. Its running-node setup failure precedes the intended adoption checks.
  This is a candidate shared fixture cause, not yet a verified repair.
- The identity predicate invariant names real production SQL:
  `src/gambits/delivery/evidence.ts:106` filters a history table with text IDs.
  It was routed to the Gambit owner, not suppressed or removed from the test.
- Other failures retain their actual contract/UI symptoms in the lossless log:
  a new native route provenance label, notices routed away from hardcoded owner
  sessions, new Review RPC methods, Gambit Builder in agent inventory, a missing
  literal guarded-command string, external planning-driver error, duplicate
  stream retry, Automata materialization failure not shown, and chart SSR
  `sharedConfig.context` absent.

These additional paths are outside the current focused fixture authorization.
Architect was given the inventory and requested to coordinate scope/owners.
No production oracles, readiness rules or schema requirements were weakened.
The two earlier advisory audit findings (estimated CRAP for lede layout and its
browser route handler) remain unsuppressed: real-font browser/cancellation
behavior is covered; this fixture repair does not refactor that validated path.

**Assembled acceptance is still failed.** No second unchanged whole-suite run
was started. Further full runs should follow cause repairs/composition, not erase
this failure. Regular Desktop, completed audio, native-review and private-copy
qualification remain incomplete.
