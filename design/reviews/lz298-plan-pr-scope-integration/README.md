# LZ-298 integration review: progressing plan/PR scope and Since landed heads

Auditor review of composed candidate `0f8a5c577` (signed merge of main `7793b6cbe` with the implementor
artifact `a20ebaf15`). Runtime task `4767d59a-8498-4fa6-bdc4-0a1116b34973` was not touched.
Native worktree: `opencode-lazers.worktrees/lz298-integration-review`.

## Composition

- `7793b6cbe` already contains `344cd0fac` (driver fix: optional persisted Review fields), as well as
  `b37ad0fb0`, `04c30207d` and the GUI plan-workspace schema isolation. No further merge was needed
  at review time. `a20ebaf15` does not touch `src/code-review/ui/state.ts`.
- LZ-298 adds no persisted Review fields. Plan scope association and landed-head choices are
  derived (`createLatest`) state. A landed Since head writes only the existing optional
  `request.baseComparisonID`/`headComparisonID` through `setRequest`, which clears `comparisonID` and
  `integrationID`. A new state test round-trips that shape with `undefined` values.

## Contract findings

| Area                  | Finding                                                                                                                                                                                                                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Single authority      | `plan-scope.ts` reads the target only through the registered `CodeReviewIntegrations.list` RPC. The server returns the current row from `CodeReviewIntegrationTargetStore` (`withCurrentTarget`). There is no UI store, no copied PR record and no guess at `main`. A base that differs from the pinned plan comparison is reported as unavailable.          |
| Task vs Plan          | Covered by the real-fixture `plan-pr-scope.test.ts`: Plan scope excludes the worker-only file, and Task scope contains it. A refreshed branch (Architect resolution) and a changed PR (#42→#43) are reconciled through the producer target-store controls. The pinned source window is unchanged.                                                            |
| Since (user decision) | `since-comparison-pair.ts`: the base still goes through `requireReviewedComparison`. The head must be reviewed, or a proven landed comparison whose task, plan, attempt and exact range match the integration on a target that contains the task. `distinctTargetRevisions` and `assertPairProgression` are unchanged.                                       |
| Since UI              | `since-heads.ts` offers only later proven integrations on the reviewed baseline's target. `since-head-selection.ts` re-resolves the selected head natively and checks its identity before applying it. Stale choices and aborts are guarded, and `onCleanup` aborts the in-flight resolve.                                                                   |
| Lifetimes             | The new UI code uses only `createLatest`, `createMemo` and `createEffect` under the panel owner. It creates no subscriptions or streams of its own.                                                                                                                                                                                                          |
| GUI bundle            | The new UI modules import `contract.ts` schemas and types only. `commitIsAncestor`, `CodeReviewIntegrationTargetStore`, `recordedIntegrationProgression` and `bun:sqlite` are absent from `dist/gui-experimental.cjs`. The bundle's existing `node:child_process`/`rev-parse` comes from `src/verification/opencode/owned-launch.ts`, which predates LZ-298. |
| Real landings         | Tests record modern proven integrations through `CodeReviewIntegrationStore.recordIntegrationIn` on real fixtures. No legacy events are turned into proven ranges.                                                                                                                                                                                           |

### Scope divergence

`a20ebaf15` edits `src/code-review/comparisons/since-comparison-pair.ts` and
`comparisons.test.ts`, which are outside the task `writeScope`. Task advice authorizes these edits for
the user's Since decision. It does not edit `selection.ts` or `src/tasks/links.ts`. All other files fall
within `ui/**`, `usage.md` and `consumer-integration/**`.

## Actions

`83313a162 test(code-review): guard Since landed-head and persisted head selection`

- `comparisons.test.ts`: a new test covers three heads that must be rejected:
  - a reversed pair (later landed range reviewed as the base, earlier unreviewed landed range as the head);
  - an unreviewed head with `uncertain` lineage;
  - an unreviewed landed head on a different target. When marked reviewed, it still fails the progression check.
- Mutation check: removing the `proven` and target-containment conditions from `matchesLandedComparison` makes this test fail.
- `state.test.ts`: a landed Since head selection round-trips through the persisted Review store with
  cleared optional fields.

No product defects were demonstrated, so no source changes were made.

## Checks (all on `83313a162` unless noted)

| Command                                                                                                                   | Result                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run verify`                                                                                                          | exit 0. Lint warnings exist before this change; no type errors.                                                                                                   |
| `git diff --check`                                                                                                        | exit 0                                                                                                                                                            |
| `bun test --timeout 120000 src/code-review/ test/code-review/ test/plan-workspaces/ src/streams/ src/tasks/links.test.ts` | 497 pass, 0 fail. This is a superset of the task's consumer-tests and native-tests commands. On `0f8a5c577` the same run gave 495 pass.                           |
| `bun run build:server`                                                                                                    | exit 0                                                                                                                                                            |
| `bun run build:gui`                                                                                                       | exit 0. The bundle evaluates without a renderer process global.                                                                                                   |
| `lz-fallow-report` before / after                                                                                         | `13cfd815-625f-4c8f-a6a2-472bbd4ee79d` / `fe5dfc9f-8b89-484f-83f6-70ddbf643315`. Dead code 24→24, duplication 4→4, health 4945→4947 (the two new test functions). |
| `lz-fallow-audit` (LZ-298 paths and review tests)                                                                         | clean, pass. One inherited finding: unused type `CodeReviewComparison` at `panel.tsx:1411`.                                                                       |

The combined report's unused `PlanWorkspaceBindingSchema` re-export (`binding.ts:7`) and the `streams/rpc.ts`
open complexity are both already on main, so they are not attributed to LZ-298.

## Remaining gaps

1. Plan/PR scope finds the target only through a plan task that already has an integration row. If
   the plan target is registered but nothing has landed yet, it shows "No native plan target is
   available." Fixing this needs a registered target read, which belongs to the LZ-296 producer
   (`src/code-review/integrations/**`, outside scope).
2. Landed-head choices cover only the integration pages already loaded in Changes. Newer ranges on
   later pages appear after "load more". The UI uses created-order as a hint; the server's
   `recordedProgression` remains the authority and rejects non-unique chains.

## Desktop probes for the driver

1. Open Changes in Plan mode for a progressing plan that has one landed task and no combined
   artifact. Expect the "Plan/PR scope · local branch … · local a→b" line and an "Open PR #N" link to
   the target's PR. The worker-only file is absent in Plan mode and present in Task mode.
2. Advance the target branch (Architect resolution) or change the PR, then press Refresh. The range
   and PR link update, and an open pinned source link still shows the old content.
3. Since: choose a reviewed baseline. The head list offers "Landed · branch · PR #N · a→b" for later
   landed ranges without marking them reviewed. Choosing one resolves.
4. Since: an unreviewed worker attempt as head is rejected with a visible error. Reviewed-snapshot
   heads still work.
5. Trajectory→Changes navigation, followed by landed-head selection, persists without a SchemaError.
