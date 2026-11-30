# LZ-311 integration review, round 1

Review `74ded0aa-cbe4-46b1-b2f2-b7bb066a2760`, staged candidate `faf9610ac`.
Reviewed the task's actual `6340342c0..aad3700f1` change and its composition on
`66531fded`; the supplied broader range also contains independent main changes.
No synchronization, live/private data, service activation, Desktop reload or inference.

## Findings and decisions

| Finding                                                    | Cause and disposition                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Combined cleanup throws before reaching cleanup.           | The worker base predates required managed review. Added the existing `acceptIntegrationReview` helper, then asserted four native removals against the exact recorded task, graph and review workspace identities. Dirty foreign work, origin sentinel, queued human/worker/foreign notices and native receipts remain asserted. Fixed in `b8b99837`. |
| Large cleanup-discovery fixture fails its SQL insert.      | Main added an eleventh plan column. Named the ten authored columns instead of depending on physical table shape. No assertions removed. Fixed in `b8b99837`.                                                                                                                                                                                         |
| New `CANDIDATE_CAPTURED` producer has no trajectory label. | Added its label to the existing consumer and asserted production discovery and display. No registry or suppression. Fixed in `feef7085`.                                                                                                                                                                                                             |
| Full trajectory discovery hangs before yielding results.   | The TypeScript scanner can return a zero-width private identifier at a standalone JSX hash. Reused the delivered LZ-294 two-line rescan guard and both regressions from `1b72abd6a` / original `c8889fb3057c7167360da4418e25b4acbad24d08`; no replacement harness. Guard in `3b35c4c4`, discovery regression in `feef7085`.                          |

The publication owner journals the created commit before updating Git, and reconciles that
identity before starting another check. It does not recompute a signed commit after restart
or reset a newer authored HEAD. The new production-wired cases exercise interruptions on
both sides of the Git update, including a later authored commit. Convergence stops after
two changing successful executions, retains their unchecked output, and requires checking
that retained candidate after correction/reconcile. Failed legacy receipts cannot cross a
new worker input; takeover resubmission preserves the attempt and authored ancestry.
No additional defect in these changed production paths was demonstrated.

## Observed commands

Environment: installed checkout dependencies, Bun `1.4.4-canary.1 (da867c60b)`, configured
Git identity/signing. No exported variables, home changes or external SDK setup.
Builds wrote only this review checkout's ignored `dist`; Architect owns activation.

| Exact command                                                                                                                                                                                                                                                      | Results, in execution order                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun test --timeout 120000 src/runner/runtime-combined.test.ts --test-name-pattern 'reviewed combined merge removes'`                                                                                                                                              | Initial: exit 1, 0 pass / 1 fail / 24 filtered, required review absent. After fixture repair: exit 0, 1 pass / 24 filtered / 25 assertions. After adding the explicit non-null workspace assertion: exit 0, 1 pass / 24 filtered / 26 assertions. |
| `bun test --timeout 120000 ./test/verification-recovery/`                                                                                                                                                                                                          | Exit 0: 9 pass, 115 assertions.                                                                                                                                                                                                                   |
| `bun test --timeout 120000 test/trajectory-panel/event-names.test.ts test/trajectory-panel/event-discovery/recorded-transitions.test.ts`                                                                                                                           | Did not finish in 120 seconds; moved to background, then explicitly terminated with SIGTERM (exit 143). No passing result claimed. The inherited scanner hang was then repaired.                                                                  |
| `bun test --timeout 120000 test/trajectory-panel/event-discovery/recorded-transitions.test.ts`                                                                                                                                                                     | Before adding the hash and candidate regressions: exit 0, 5 pass / 12 assertions.                                                                                                                                                                 |
| `bun test --timeout 120000 test/trajectory-panel/event-names.test.ts test/trajectory-panel/event-discovery/recorded-transitions.test.ts test/trajectory-panel/event-discovery/source-tokens.test.ts`                                                               | After the hash guard: exit 1, 11 pass / 1 fail / 108 assertions. Full enumeration now terminates but fails its inherited required-event assertion, described below. This command has not passed.                                                  |
| `bun test --timeout 120000 src/runner/runtime-checks.test.ts src/runner/runtime-retained-repair.test.ts src/runner/runtime-continuation.test.ts src/runner/runtime-combined.test.ts src/runner/cleanup-convergence.test.ts src/runner/lifecycle-dead-ends.test.ts` | First: exit 1, 97 pass / 1 fail / 2,321 assertions (positional cleanup fixture insert). After naming columns: exit 0, 98 pass / 2,341 assertions. Bun ran five files, not six: `runtime-checks.test.ts` does not exist and supplies no coverage.  |
| `bun test --timeout 120000 src/runner/runtime-verification.test.ts src/runner/candidate-capture.test.ts src/runner/runtime-takeover.test.ts src/runner/runtime-effect-recovery.test.ts`                                                                            | Exit 0: 80 pass / 974 assertions. Explicit actual verification/capture coverage, plus takeover and crash-recovery regressions.                                                                                                                    |
| `bun run verify && git diff --check`                                                                                                                                                                                                                               | First: exit 1, review-added nullable workspace assertion failed typecheck. Corrected the assertion; second run exit 0, 1,866 files typechecked. Both runs performed formatter/lint autofix; inherited unrelated lint warnings remain.             |
| `bun run build:server`                                                                                                                                                                                                                                             | Exit 0.                                                                                                                                                                                                                                           |
| `bun test --timeout 120000 test/trajectory-panel/event-discovery/ test/trajectory-panel/event-names.test.ts --test-name-pattern 'discovers the production\|row titles\|hash\|recorded names\|config values\|regular-expression\|constant lookup\|raw SQL'`         | Exit 0: 9 pass / 4 filtered / 29 assertions. Includes real candidate producer discovery/display and reused hash regressions. This focused run does not replace the failed full enumeration above.                                                 |
| `bun run build:gui`                                                                                                                                                                                                                                                | Exit 0; GUI bundle evaluates without a renderer process global. Existing Vite `inlineDynamicImports` deprecation warning.                                                                                                                         |
| `bun test --timeout 120000 src/runner/cleanup-convergence.test.ts --test-name-pattern 'bounded native fallback'`                                                                                                                                                   | Exit 0: 1 pass / 2 filtered / 26 assertions. Cleanup-only convergence and separate queue-review cadence both asserted.                                                                                                                            |

All four declared task commands were selected; none omitted. No combined-scope check was
declared. The nonexistent regression path is not counted as tested.

## Inherited trajectory-discovery limitation

The now-terminating full enumeration does not discover `WORKER_CONCERN_RAISED`.
Current `src/recovery/detector.ts:833` uses an identifier-default parameter and an explicit
return annotation. The existing lexical discovery helper does not resolve that pattern.
The production concern is still labelled and is not affected by candidate publication.

A read-only enumeration also identifies twelve pre-existing consumer omissions:
`CANCELLED_TASK_HOLD_RELEASED`, `INTEGRATION_REVIEW_OBSERVATION_FAILED`,
`INTEGRATION_TARGET_RECONCILED`, `INTEGRATION_TARGET_RECORDED`, `MODEL_CHANGED`,
`MODEL_CHANGE_INTENDED`, `PLAN_HOME_OBSERVED`, `PLAN_MODEL_CHANGED`,
`SCOPE_INSTRUCTION_RENEWED`, `TASK_CANCEL_HOLD_RELEASED`, `TASK_CANCEL_REQUESTED`,
and `TASK_CANCEL_SETTLED`. They use the existing humanized fallback. These are not new
LZ-311 events. Left unchanged rather than redesigning the discovery harness or expanding
this task-scoped review into other feature consumers. No test, required name or assertion
was skipped or deleted; the full command remains an explicitly reported failure.

## Audit and boundaries

Reused durable baseline `6d16dbcf-15f8-40dc-b6f9-db60ec103ef4` and follow-up
`76aefe55-53a6-4731-8d40-7c6d5394240e`, reading candidate-publication and existing
verification-candidate complexity findings. No new score gate, suppression or duplicate scan.
Existing preparation complexity remains outside this bounded recovery repair.

Out-of-original-scope edits are the existing trajectory consumer and discovery tests/helper:
required to label the new publication event and run its real source-discovery regression.
The separate retained-verification preparation/execution/schema/external-qualification
review remains with its assigned Auditor; those paths were not edited or independently
qualified here. Fixture fault injection proves these persistence boundaries, not a live
OpenCode process-kill experiment.
