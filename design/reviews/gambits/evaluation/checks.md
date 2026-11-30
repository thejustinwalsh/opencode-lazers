# Worker check ledger

Bun `1.4.4-canary.1 (da867c60b)`, assigned checkout. No external configuration,
SDK installation, service reload or exported environment variable was needed.
The native test creates its own isolated SDK storage/config and scripted transport.
Runtime acceptance/build/audit results are not claimed here.

| Exact command                                                                                                                        | Observed result                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun test --timeout 120000 test/gambits/delivery/delivery.test.ts test/gambits/gambits.test.ts`                                      | Initial: 27 passed, 5 failed. Old tests assumed alternation, repeated identical revisions and paid unchanged weekly reviews. Updated expectations and explicit task-hash fixture partitions. Exact rerun: **32 passed, 0 failed**.                                                        |
| `bun test --timeout 120000 test/gambits/evaluation/ test/gambits/delivery/delivery.test.ts test/gambits/gambits.test.ts`             | Initial: 42 passed, 1 failed. A synthetic economic bound of 40 was too wide to establish no practical improvement; the fixture now specifies a genuinely qualifying bound of 30, without changing the decision threshold. Exact rerun after further regressions: **48 passed, 0 failed**. |
| `bun test --timeout 120000 test/gambits/evaluation/ test/gambits/delivery/ test/gambits/gambits.test.ts test/gambits/native.test.ts` | **55 passed, 0 failed**. Delivery measurement fixture: 135 advice tokens, 29.46 ms first lookup, 29.06 ms reread. These are fixture lookup measurements, not inference savings.                                                                                                           |
| `bun check`                                                                                                                          | **Passed**, no type errors in 1,942 files at that checkpoint.                                                                                                                                                                                                                             |
| `bun test --timeout 120000 test/gambits/evaluation/ test/gambits/gambits.test.ts test/gambits/native.test.ts`                        | **39 passed, 0 failed**, including rejected-creation settlement.                                                                                                                                                                                                                          |
| `bun test --timeout 120000 ./test/gambits/evaluation/ test/gambits/native.test.ts`                                                   | **17 passed, 0 failed**, including actual native absence/admission-release reads and late runner correction joins.                                                                                                                                                                        |
| `git ls-files -m -o --exclude-standard -z -- '*.ts' \| xargs -0 bun fmt`                                                             | **Passed**, 20 files formatted, 8 unchanged.                                                                                                                                                                                                                                              |
| `git diff --check`                                                                                                                   | **Passed**.                                                                                                                                                                                                                                                                               |

The initial failures were reproducible expectation/fixture mismatches during
implementation, not intermittent failures. Each failed command was rerun exactly;
the broader passing variants are separate evidence, not replacements.

Remaining qualification limit: deterministic complete-basis economic fixtures
qualify cost/effort-only rules, but current production facts do not establish full
net-cost/active-effort coverage. Production economic decisions remain unresolved.
See [the rule and source reconciliation](README.md).

## Verification repair

The returned `bun run verify && git diff --check` failed on the new grouped
observation `.all()` without an explicit limit. The query now returns at most its
two schema-defined arms while aggregating every observation. The returned Fallow
audit failed on `evaluateBenefit` complexity; the evaluator now separates
posterior computation, eligibility, harm veto, economics and equivalence.
Collector, attributed-check validation and weekly inventory refresh were split
at their existing boundaries as well; no suppression was added.

| Exact command                                                                                                                                                                                             | Observed result                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun scripts/check-unbounded-reads.ts && git diff --check`                                                                                                                                                | **Passed**, 200 existing allowlisted sites, no new unbounded reads.                                                                                                                                                             |
| `bun test --timeout 120000 ./test/gambits/evaluation/ test/gambits/native.test.ts`                                                                                                                        | Two runs, each **19 passed, 0 failed** (139 then 140 assertions), including exact economic ratio bounds and ten rejected attribution variants with no partial retirement. The second also checks a missing bound in either arm. |
| `bun check`                                                                                                                                                                                               | **Passed**, no type errors in 1,945 files.                                                                                                                                                                                      |
| `bun fmt src/gambits/evaluation src/gambits/service.ts test/gambits/evaluation design/reviews/gambits/evaluation && bun lint --fix src/gambits/evaluation src/gambits/service.ts test/gambits/evaluation` | **Passed**, four files formatted; no lint problems in 13 files.                                                                                                                                                                 |

These are focused repair results, not a claim that the runtime's complete
acceptance pipeline or Fallow re-audit has passed. The original production
economic-measurement gap remains as detailed in the source reconciliation.
