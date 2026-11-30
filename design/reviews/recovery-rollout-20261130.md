# Recovery rollout — 2026-11-30

Implemented directly on main. No new OpenCode remediation tasks or release were created.
Plan: [recovery signal repair](../recovery-signal-repair-plan-20261129.md).
Reviews: [code](recovery-signal-code-review-20261129.md), [research](recovery-signal-research-review-20261129.md).
Implementation handoffs: [checkpoint](recovery-signal-implementation-20261130.md),
[integration review](integration-review-consolidation-20261130.md).

## Changes

| Area                   | Current implementation                                                                                                                                                                                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Actual process results | `commandOutcome`, `ProgressRecorder`: numeric shell exit and selected process metadata survive hooks, native events and retained replay. Tool completion stays separate. `RECONCILE_STAMP_VERSION=m2` refreshes cached projections once.                             |
| File targets           | `patchPaths` accepts host patches with trailing line endings.                                                                                                                                                                                                        |
| Check progress         | `readCheckLedger` pages the existing journal, groups exact redacted command/workdir, preserves failures across edits and unrelated passes, and records improvement or resolution.                                                                                    |
| Worker accounts        | `WorkerAccounts`, `deliverCheckpoint`: runtime requests use the exact worker binding, busy sessions and native `resume:false` steering. Seen and answered are separate facts. Completed tasks are filtered in the SQL working-set read.                              |
| Architect information  | `readRecoveryBrief`, `RecoveryBundles`: checks, outcomes, prior corrections and worker accounts travel together. Response identity changes the pending brief, including after a prior disposition.                                                                   |
| First hour             | `recordHealthCheck`, `raiseHealthChecks`: one first-hour inspection per task. It neither stops work nor marks healthy long work as struggling. No new timer.                                                                                                         |
| Correction recurrence  | `correctionOutcome`: an explicitly corrective checkpoint must be seen before a new failing run starts. A relevant edit or finished turn and no specified improvement request assessment. A later failure cannot be hidden by an earlier pass. No automatic takeover. |
| Managed Auditor review | Seven explicit XState states; shared journal/effects, command replay, capacity, native session lifecycle and cleanup. Typed report tool replaces prose JSON extraction. Exact-target-head and review-identity-hash gates were removed.                               |
| Installation boundary  | `integrationReviewInstallationExtension` installs/migrates before core startup. Reader construction does not install schemas; fixtures use the same installer explicitly.                                                                                            |

Main commits: `3880dab14`, `7a358ecd7`, `698808f8`, `bbfd9afba`, `73288aa8c`,
`fa8f49e81`, `7b90c15b4`, `f8658232`.

The LZ-305 consolidation removes **1,152 production lines** from the retained candidate;
its integration-review source directory falls from 2,830 to 1,764 lines. The original
worker commits remain ancestors of main. The checkpoint work adds observation and
reporting to existing stores; it does not add a second runner or a model/provider gate.

## Completed checks

- `bun run verify`: auto-format, lint fixes, read-policy checks and typecheck passed.
- 147 focused tests across worker accounts, recovery bundles/controls, native adapters,
  host messages and idle behavior passed on the recovery merge.
- 88 tests across 13 files passed on the combined integration/recovery tree: managed
  review, capacity, migration, real scheduling writers, PR-worktree flows, lifecycle,
  outcomes, accounts and idle behavior.
- After removing constructor installation, 67 tests across six files passed,
  including upgrades, inspections, real scheduling readers and recorder replay.
- Working-set filter: 30 tests passed. Observed-edit/size wording correction:
  69 tests across detector, recovery signal and bundle files passed.
- Server and GUI builds passed; the GUI bundle evaluator passed. The final wording
  change rebuilt the server only.

These runs overlap. They are not a count of distinct tests. Interrupted broad suites
are not passing results. Existing broader failures are listed in the two implementation
handoffs; no claim that the full repository suite is green is made.

The idle regression still checks zero writes, zero atomic transactions, constant reads
per unchanged tick and no repeated host-history scan. Its fixed pre-feature read-count
ceiling was removed; the observed fixed cost was 71 reads/tick in the recovery-only run.

## Native observations

Regular OpenCode only; no isolated Desktop was launched.

1. Native `location.reload()` completed in 3,544 ms at Unix ms `1796003584116`.
   LZ-294 worker `ses_7c7b061a82684f9086804d584bd35d7c` and Architect
   `ses_58ebe65a080243f381c1cff6d7a9f0e6` were active before and after.
2. One user-authorized window reload loaded the GUI. Tasks loaded and showed running
   workers, dependencies and the new assessment advice. Tasks, Changes, Trajectory,
   Radar, Models and Plan were registered in the native panel picker.
3. Runtime account `detector-account:113bdeeb-258b-5734-afe6-7ebb1138b136` for LZ-294
   was requested at 01:50:10.177Z and answered at 01:50:40.861Z: 30.684 s.
   Account `detector-account:3aceb8cd-7aaf-53c3-aa14-5ed9cb174647` for LZ-315 was
   requested at 01:53:54.073Z and answered at 01:54:12.454Z: 18.381 s.
   Both were admitted and have durable consumption and response rows. These two
   consumption rows were recorded by the answering workers; they do not demonstrate
   the unanswered-worker observer path, which is covered by tests.
4. Native Architect messages contain the recovery bundles and first-hour notice.
   Delivered bundle `033c51d24e9159e2cdba778e3c4b9664e73a0e4eddf2d2faff3553ce36304229`
   contains LZ-315's account; `22a9fa1e9b45b270ee910c109f0618f563272d2f66566b1df18f5f9b6394616b`
   contains LZ-294's account. Later bundles carry the subsequent repair accounts.
5. In real LZ-315 work, Architect repaired integration-target membership after a
   stage refusal, then staged the review. A registered Auditor identified a process
   bookkeeping/history-write ordering defect. Architect rejected the candidate,
   attached the concrete correction and requested retained repair of the same attempt
   `cd52c984-294a-4646-b7a5-4be8bf0caeab`. That worker reported repair commits
   `1197348fe` / `cb2100a30`. This demonstrates investigation and same-worker repair;
   it does not claim final LZ-315 integration.
6. LZ-294's account described partial implementation. Its exact bound worktree had
   42 changed files (+542/-143), despite the old “keeps reading without changing a
   file” notice. Shell edits are outside that counter's coverage. `f8658232` corrects
   this assumption: notices and brief labels name observed edit/patch events, and
   size-only signals request a progress account rather than a failure assessment.
7. The final server-only reload completed in 3,263 ms at Unix ms `1796004311681`,
   preserving those same worker/Architect sessions. No second window reload occurred.

Account response latency is measured; token savings and an intervention benefit are
not. Runtime starts no separate agent/session for an account. Responding can consume
additional model steps and tokens within the existing worker turn.

## Operator corrections and cleanup

The external Opus consolidation command used an unsupported awk expression, produced
an empty file list and accidentally launched the whole suite. Two old test runs had
consumed roughly ten CPU minutes each after about 19 wall minutes. They were stopped;
logs, source and sessions were preserved. The same saved Opus sessions resumed with
explicit file paths and later returned implementation handoffs. This was an external
driver error, not a new LAZERS task deadline or restriction. No production guard was
added for it.

Both native remediation worktrees were clean and fully merged, then removed through
OpenCode `worktree.remove(force:false)`. The consolidation's extra `/private/tmp/lz305-base`
scratch checkout was also removed natively. Original task worktrees and workers remain
under Architect/runtime ownership. No useful worker work was discarded.

## Remaining observation boundaries

The real unanswered-worker consumption path and a failed corrective checkpoint
recurrence were not manufactured in live work; tests cover them. Shell reads/edits
and masked process exits are not complete filesystem/process telemetry. Ordinary
nonzero commands can request an account; Architect must identify the cause. Native
LZ-315 review/integration and the rest of the queue continue through Architect.

## Follow-up defects observed during rollout

### Cancelled task still blocks its plan

After Architect cancelled only LZ-320 and unpaused/reconciled its optional plan
`f9d6ee9f-ed67-4426-ae7a-2256c5515061`, a read-only query still returned `blocked`
with reason `Task 361b417b-1175-4f2e-a1d9-b1f922efbff4: cancelled`. LZ-316 through
LZ-319 remained queued; LZ-321 remained accepted.

`PlanStep.step` finds any node in `failed|cancelled|exhausted|blocked` and calls
`hold` before returning the scheduling-selection holds. Its finish predicate also
requires every node to be accepted or incorporated. `reconcileCancelledDependencies`
removes dependency edges to cancelled prerequisites, but that does not remove this
plan-wide hold. These are separate decisions in the same scheduler. The task-cancel
regression that finishes a surviving sibling does not assert subsequent queued
dispatch or final plan disposition. This defect is not closed by the recovery fixes.

### Changes Live comparison remains loading

Regular Desktop reproduction: Tasks → LZ-294 → More task actions → Open changes →
comparison selector → Live. Task comparison first reported “This task has no attempt
with recorded work yet.” Live comparison then retained “Loading the review” and
skeleton rows across several minutes while the worker edited its bound checkout.
No file list or content appeared during this observation. Snapshot identifiers
changed, ending at `0144cb4c8cff31d690d978a4f5c360e4fc550444adff26f2521288e81467a24`;
base/head were `bdd865e3e198cfa8613458de765d1d6d4b72b14e`.

The empty-attempt message and `comparisonLoading` are in
`src/code-review/ui/panel.tsx`. Changing snapshot identifiers do not establish the
cause. The loading path needs a code-level reproduction before a correction; no
claim of completed Changes UI or release readiness follows from this rollout.
