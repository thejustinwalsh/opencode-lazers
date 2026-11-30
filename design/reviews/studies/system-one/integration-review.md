# System One study: integration review

Registered Auditor review of the accepted LZ321 delivery for Parent integration. Review only:
no new task, study run or inference request was made. No formal review ID or database record
exists for this review; the 305 review runner is on hold and was not used.

## Identity

| Item              | Value                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------- |
| Reviewer          | native OpenCode Auditor session `ses_dd6209f74ffeRFpMkEkAChgSNK`                                        |
| Route             | `anthropic/claude-opus-5-5` (configured host route; effort not observable)                              |
| Accepted LZ321    | `c54a006bd0e0b6c98c5acef626fbbc738e4d553e`                                                              |
| Base under review | `b54ef5f011e35f8b1cb366a9e3e52ac41af70423` (Root base `c482c444a` + LZ321)                              |
| Review worktree   | native `…/b5da4c/audit-system-one-integration-20261129`, branch `audit/system-one-integration-20261129` |
| Raw artifact      | [`results.json`](./results.json), started `2026-11-29T22:47:38.378Z`                                    |

## What was checked

Sources read before judgement: `src/studies/system-one/{command,contract,corpus,replay,report,routes}.ts`,
`src/planning/decision/{deciders,external-decisions}.ts`, the `scripts/planning-report.ts` diff,
`test/studies/system-one/*.test.ts`, the pinned `model.d.ts` cost-tier schema, and the README.

- **Oracle isolation.** Each attempt sends only `testCase.state` and `{ answer: testCase.question }`;
  `oracle` never reaches a model prompt (`replay.ts` `runAttempt`; asserted in
  `replay.test.ts`). Correctness (`expected`), usefulness (`useful` set) and agreement with
  local D1 are computed separately (`report.ts`).
- **Routes.** Go routes come only from native `model.list({ types: ["decision"] })`, enabled
  `opencode-go` models, one route per variant; variant is forwarded to
  `generate.decisions`. A `ModelNotFoundError`/`UnsupportedModelError` marks the route
  unavailable with no replacement request or synthesized answer. The production
  `deciderFor` path is unchanged (its setting carries no variant).
- **Receipt reconciliation.** Recomputing `summarizeSystemOneStudy(results.study)` equals the
  stored `summary` exactly. 4 routes × 30 scheduled = 120 attempts, all `answered`, all issued;
  local D1 30/30 answered, 18 correct and 18 useful. Every README table value (correct/useful,
  D1 agreement 18/20/20 of 30, 15/15 repeat stability, p50/p95, input/output tokens, uncached
  catalog estimates) matches the recomputation. Receipt corpus SHA equals the current corpus.
- **Limits stated honestly.** README states the 15-case public synthetic corpus is small and
  not production; agreement ≠ correctness; exact cost unknown (no cache-token counts); the
  local D1 checkpoint revision is unidentified; the first failed run is supported only by the
  prior-session narrative, its raw receipt was not recovered, and nothing was fabricated in
  its place.

## Finding and fix

| Finding                                                                                                                 | Consequence                                                                                                           | Fix                                                                             |
| ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `corpus.test.ts` compared `SYSTEM_ONE_CORPUS_SHA256` to a hash recomputed from the same corpus, so it could never fail. | An edit to the "frozen" corpus would silently change the hash and detach `results.json` and the README from the code. | Pinned the literal `b3395a4e…f180a4` recorded in `results.json` (commit below). |

No other defect found. Original artifacts (`results.json`, README) are unchanged.

## Checks (on the review candidate)

| Command                                                                                                                       | Outcome                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run verify`                                                                                                              | exit 0 (fmt/lint autofix made no changes; 0 type errors)                                                                                                                                                    |
| `git diff --check`                                                                                                            | clean                                                                                                                                                                                                       |
| `bun test --timeout 120000 ./test/studies/system-one/ scripts/planning-report.test.ts src/planning/decision/deciders.test.ts` | 26 pass, 0 fail, 4 files                                                                                                                                                                                    |
| `bun run build:server`                                                                                                        | exit 0                                                                                                                                                                                                      |
| `lz-fallow-audit` before and after (base `c482c444a`)                                                                         | clean, verdict pass; 0 new errors/warnings; 4 inherited complexity findings in `scripts/planning-report.ts` (`decisionReport`, `reviewsReport`, `outcomesReport`, `main`) predate this change and were left |

Omitted by design: no study rerun, no inference, no benchmark, no server, profile or window
reload, no Root/main/Driver edits, no ONNX study resumption.
