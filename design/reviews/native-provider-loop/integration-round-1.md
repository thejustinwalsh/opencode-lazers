# LZ-323 integration review, round 1

Review `13466af6-87e3-49b4-b767-2c5b4429fc5a`, candidate `9f55cf0ec`.
Fresh source inspection and checks used the installed Bun
`1.4.4-canary.1 (da867c60b)`, Effect 4.1.0, and pinned OpenCode 2.4.2 packages.
No SDK installation, private user configuration, credentials, listener, Desktop,
live bundle build, service reload, or production-source modification was needed.

## Findings and repairs

| Finding                                                                                                         | Cause                                                                                                                             | Repair                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Assigned input and verification receipt were read but not validated against native history and check execution. | Assertions stopped at attempt/effect state.                                                                                       | Cross-check native project, session, agent, route, workspace, attempt metadata, assigned user message and task ID; validate the successful check's command, cwd, artifact, exit status and settled process. |
| Terminal-failure scenario could fail on an unrelated Architect notice.                                          | Global request arrays were compared while asynchronous outcome delivery could be between `model.request` and provider invocation. | Compare the exact worker sessions whose native turns have settled. Unclassified/unscripted request checks remain.                                                                                           |

The request-array race was observed once after adding native binding readbacks:
an Architect primary request existed only in the hook array, while both worker
turns and independent plan outcomes were already settled. This is not a worker
failure. The narrower comparison preserves worker attribution without requiring
unrelated notification traffic to stop.

The first assertion-development run also exposed two incorrect new assumptions:
effect receipts wrap the result in `check`, and native recovery can add another
user input. The final assertions read that envelope and identify the exact
currently assigned input rather than assuming the whole session has one input.
No runtime behavior or acceptance rule was changed.

## Commands observed in this review

All four declared checks were selected; no combined check was declared.

| Exact command                                                                                                                                                                                                                                                          | Observations                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run verify && git diff --check`                                                                                                                                                                                                                                   | Exit 0 before edits and after source fixes; formatter made no changes, typecheck passed. Existing repository lint warnings remain outside this change.                                                                                                                                                                              |
| `bun test --timeout 120000 ./test/native-provider-loop/`                                                                                                                                                                                                               | Initial candidate: two immediate consecutive passes, 5/5 tests, 47.91 s and 44.23 s. Assertion-development run: 2 pass/3 fail, 46.57 s, causes above. Final source commit `34ff0225b`: two immediate consecutive passes, 5/5 tests and 15 outer assertions each, 48.52 s and 45.42 s. Child scenarios execute their own assertions. |
| `bun test --timeout 120000 src/runner/plan-work.test.ts src/runner/plan-work-runtime.test.ts src/runner/plan-work-races.test.ts src/runner/plan-cleanup-races.test.ts src/runner/plan-shared-sources.test.ts src/runner/native.test.ts src/runner/integration-review/` | Exit 0: 110 tests, 897 assertions, 46.94 s on the staged candidate. No production changes followed.                                                                                                                                                                                                                                 |
| `LAZERS_NATIVE_NEGATIVE_PROBE=tool-result bun test --timeout 120000 ./test/native-provider-loop/native-scheduler.scenario.ts`                                                                                                                                          | Expected exit 1 before and after fixes, exclusively at the missing tool-result assertion; 25 and 29 assertions respectively. Final run: 8.89 s. Not counted as a normal-suite failure.                                                                                                                                              |
| `bun test --timeout 120000 ./test/native-provider-loop/ -t 'restart'`                                                                                                                                                                                                  | Exit 0 after correcting the assertion assumptions: 1 pass, 4 filtered, 18.08 s. This filtered run does not replace either final full-suite run.                                                                                                                                                                                     |

Focused automatic fixes and typecheck also passed:
`bun fmt test/native-provider-loop && bun lint --fix test/native-provider-loop && bun fmt test/native-provider-loop && bun check`.
The first invocation continued into the assertion-development full-suite failure;
the second continued into the passing filtered restart command above.

`lz-fallow-audit` before and after source fixes: 0 errors, 16 test-only complexity
warnings. Retained: chronological native scenarios expose their ordering and
assertions directly; splitting them merely to lower estimated complexity would
obscure this review's behavior checks. No suppression was added.

## Boundary limits

The public `ServerFetch.make` scope, actual plugin loader, service health/PID,
native tools, worktrees, durable LAZERS records and verification were inspected.
The provider alone scripts responses. Restart closes/reopens the native host
scope, not the OS process. Existing current-runtime native-job and cancellation
regressions passed in the scheduler command; these scenarios do not qualify
every background-job interleaving, real inference, or Desktop behavior.
