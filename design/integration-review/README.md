# Native integration review

`lz-integration-review` is the release boundary between accepted implementation work and an
Architect's `lz-plan-command` integration receipt. The Architect stages a coherent exact candidate,
the registered native Auditor reviews and may append fixes, and the Architect decides whether to
finalize. `recordIntegration` enforces this for task, plan, batch, managed-target and legacy-trunk
routes in the same transaction that records the landing. Target selection or reconciliation alone
never satisfies the gate.

## Control and identity

The registered control is `lz-integration-review`; its `IntegrationReviewInput` contract is in
[`src/runner/integration-review/contract.ts`](../../src/runner/integration-review/contract.ts).
The `stage` input binds:

- project and plan;
- task or plan scope, sorted participant task IDs, and accepted artifact(s);
- exact accepted attempt IDs, source base commits, and declared task verification commands;
- target ID (or legacy branch identity), target branch and observed baseline/HEAD.

The store derives an idempotent identity key from that candidate and participant set. A duplicate
start cannot allocate a second active session or prompt. Changed candidate, participants or target
identity produces a different staged review; unrelated target advancement can be explicitly
reconciled only while the same final commit remains on the target.

The review worktree and native effect are retained through interruption, rejection, failed checks and
missing-session recovery. Worktree removal goes through the ordinary cleanup lifecycle: exact native
and Git inventory, filesystem absence, session quiescence, and location retirement are still
required. Review sessions share delegated-agent capacity with native helpers and use the registered
Auditor role. A running session pins its exact route; a replacement uses the latest saved Auditor
assignment and does not substitute a failed configured route.

## Report contract

The Auditor returns one `lazers-integration-review-report/v1` object. The schema is
`IntegrationReviewReportSchema`; validation also proves the exact candidate, descendant/fix
lineage, clean current worktree, committed paths, check coverage and command outcomes. A final report
has findings and fixes (possibly empty), a final commit and concerns (possibly empty). Every declared
check is selected, explicitly omitted with a reason, or marked uncertain; each participant with
behavior checks and the combined candidate with checks must have at least one selected check.
Uncertain coverage, open findings and failed checks leave the report in `repair-needed`.

This complete report example follows the registered contract:

```json
{
  "schema": "lazers-integration-review-report/v1",
  "reviewID": "10000000-0000-4000-8000-000000000001",
  "candidate": {
    "head": "2222222222222222222222222222222222222222",
    "stagedHead": "2222222222222222222222222222222222222222",
    "targetBaselineHead": "1111111111111111111111111111111111111111",
    "artifact": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "targetID": "20000000-0000-4000-8000-000000000001",
    "targetBranch": "feature/checkout",
    "taskIDs": ["30000000-0000-4000-8000-000000000001"],
    "participants": [
      {
        "taskID": "30000000-0000-4000-8000-000000000001",
        "attemptID": "40000000-0000-4000-8000-000000000001",
        "artifact": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "baseCommit": "1111111111111111111111111111111111111111"
      }
    ]
  },
  "findings": [
    {
      "id": "checkout-boundary",
      "severity": "medium",
      "summary": "The boundary was corrected in the appended commit.",
      "path": "src/checkout.ts",
      "disposition": "fixed"
    }
  ],
  "fixes": [
    {
      "commit": "3333333333333333333333333333333333333333",
      "summary": "Append the boundary correction.",
      "findingIDs": ["checkout-boundary"],
      "paths": ["src/checkout.ts"]
    }
  ],
  "coverage": {
    "selected": [
      "task:30000000-0000-4000-8000-000000000001:checkout-behavior",
      "combined:checkout-integration"
    ],
    "omitted": [],
    "uncertain": []
  },
  "checks": [
    {
      "id": "task:30000000-0000-4000-8000-000000000001:checkout-behavior",
      "command": "bun test --timeout 120000 src/checkout.test.ts",
      "result": "passed",
      "exitCode": 0,
      "evidence": "The checkout behavior tests passed."
    },
    {
      "id": "combined:checkout-integration",
      "command": "bun test --timeout 120000 src/checkout.integration.test.ts",
      "result": "passed",
      "exitCode": 0,
      "evidence": "The integration tests passed."
    }
  ],
  "finalCommit": "3333333333333333333333333333333333333333",
  "concerns": []
}
```

The example is illustrative; actual check IDs and commands come from the accepted task proposals and
plan. The Auditor reports real observed outcomes, not fixture values or inferred passes.

## Architect judgment and consumers

`start` and `resume` execute one intentional native Auditor round. `inspect` returns the durable
record and append-only history. `finalize` revalidates the report and proves its final commit is
already on the selected target; it records the Architect's reason and accepted target HEAD. `reject`
retains the session, report, fixes and worktree and advertises a resume path. `reconcile` records
reasoned reuse of an unchanged reviewed range after unrelated target movement. There is no automatic
handoff, integration or retry loop.

Task detail, full plan inspection and trajectory plan views expose `integrationReviews`: phase,
candidate/target/participant identity, session and pinned route, report findings/fixes/checks,
final commit, concerns, reason, timestamps and currently available Architect actions. Trajectory
text passes through its privacy sanitizer. The result follows durable review history; it is not an
independent approval signal.

The runbook with actual registered-control examples is
[`src/guidance/integration-review.md`](../../src/guidance/integration-review.md). Positive
production-control tests exercise it through the registered tool and verify that the ordinary
integration command succeeds only after Architect finalization.

## Upgrade boundary

`integration-review` installs as a `SchemaInstallationExtension` in
`src/storage/installation/integration-review.ts`, before core activation. Its DDL and module
generation join the existing outer startup transaction. It performs no host work or runtime
activation inside that transaction. A failed install leaves neither review tables nor a module
generation marker and can be retried on the same connection. Existing task/attempt/artifact data and
integration receipts are unchanged: already-integrated history remains valid; retained unintegrated
candidates acquire review identity only when the Architect stages them.
