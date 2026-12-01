# LZ-322 retained fixture repair

Continues `45acd087c` in the same `af23b448-e46f-4fb3-994c-809ce2d21c07`
checkout/session. Architect authorized these test-only changes after the second
runtime verification settled. That verification passed quality, release tests,
website types and installed packaging; assembled tests failed. Its audit had
zero errors and two advisory warnings. These are supplied runtime results, not
new worker-run checks.

## Decisions

| Finding / cause                                                                                                                             | Repair                                                                                                                                            | Preserved oracle                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| The pin inventory omitted five deliberate registrations                                                                                     | Separate signed commit `b36a2d6a564c18a5fe6e7e34ab94fb237d883d6a`, only `src/tool-signature.test.ts`; immediately reported for LZ-319 composition | Exact pin set, rare-tool exclusions and UUID-regex negative assertion                                                                |
| Direct native-tool fixture skipped required startup installers                                                                              | Reuse `installRequiredDatabase` with `waitForWriteLock`; defer the child's base installation into that transaction                                | Lost-receipt replay, changed-session/worktree retry, racing submission and real lock contention                                      |
| Scheduling fixture still passed `ownAttemptID`                                                                                              | Type as `StatusFacts`, pass current `ownAttempt: AttemptOrder`                                                                                    | Own reservation ignored, another reservation still blocks; unrelated plan homes independent                                          |
| Publication fault threw inside the outer fenced transaction, rolling back its supposedly durable journal                                    | Arm on capture, throw after the outer fence returns; independently open SQLite to assert the committed capture before runtime reopen              | Exact signed commit identity, effect lineage, no duplicate prompt, later author's source                                             |
| GC probe dereferenced in the same job before collection; interrupted fibers were not awaited                                                | Await subscription/retry fiber completion, separate deref and GC jobs                                                                             | WeakRef must clear; retired hub absent; no retry after final leave                                                                   |
| Native fixture exposed `/var` and `/private/var` as different host locations; inventories are live snapshots during asynchronous transforms | Canonicalize the temporary root before any host operation; await the actual three configured agent routes; use canonical cleanup bounds           | Real native tools, configured worker lookup, terminal failure, restart and exact interrupted attempt; no explicit-model bypass added |

The native readiness discriminator first observed an empty agent inventory,
then built-ins without configured routes. Waiting for **all three actual
configured routes**, rather than a fixed delay or a session-model override,
allows the native setup to finish. No production schema/readiness/lifecycle code
was changed.

## Worker checks before full-suite diagnosis

All commands ran in the assigned checkout with Bun
`1.4.4-canary.1 (da867c60b)`, macOS arm64. No private data, live service,
Desktop profile, external inference provider or network listener was used. Native tests
use the existing in-process public `ServerFetch` and owned subprocess harness.

| Exact command                                                                                                                                                                                                              | Actual result / conditions                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun test --timeout 120000 ./src/tool-signature.test.ts -t 'pinned tools are the read paths used on most sessions'`                                                                                                        | Pass: 1 test, 5 filtered, 1 assertion.                                                                                                                                                                                                                                                             |
| `bun check && bun test --timeout 120000 ./src/submission.test.ts ./test/plan-workspaces/scheduling.test.ts ./test/verification-recovery/publication.test.ts ./src/core/native-events/hub-lifetime.test.ts`                 | Types passed; tests failed: 33 passed, 2 failed, 1 unhandled error. Synchronous fixture installation hit the intentional write lock, then its leftover timer interfered with the next test. Repaired setup with the existing asynchronous write-lock owner and deferred child bootstrap.           |
| `bun test --timeout 120000 ./src/submission.test.ts ./test/plan-workspaces/scheduling.test.ts ./test/verification-recovery/publication.test.ts ./src/core/native-events/hub-lifetime.test.ts`                              | After bootstrap repair: 35 passed, 0 failed, 282 assertions.                                                                                                                                                                                                                                       |
| `bun test --timeout 120000 ./test/native-provider-loop/native-provider-loop.test.ts`                                                                                                                                       | Initial inventory assertion: 1 passed, 4 failed. After canonicalization and complete configured-inventory readiness: 5 passed, 0 failed, 15 outer assertions. Full child scenarios run through the pinned native SDK.                                                                              |
| `bun test --timeout 120000 ./test/native-provider-loop/native-provider-loop.test.ts -t 'public ServerFetch native session transport'`                                                                                      | Three diagnostic runs: first failed on empty inventory, second failed on built-ins before config transforms, third passed after awaiting all configured routes (1 passed, 4 filtered, 3 outer assertions).                                                                                         |
| `bun test --timeout 120000 ./src/submission.test.ts ./src/tool-signature.test.ts ./test/plan-workspaces/scheduling.test.ts ./test/verification-recovery/publication.test.ts ./src/core/native-events/hub-lifetime.test.ts` | 40 passed, 1 failed, 816 assertions. Sole failure: managed-usage output UUID rendering, whose production repair belongs to reviewed LZ-319 `5b7d9a3441bdbcc6d8671d4564a113b1bc3f1243`, not yet composed here. No oracle was weakened. This run includes the independent durable-capture assertion. |
| `bun test --timeout 120000 ./test/plan-workspaces/scheduling.test.ts ./src/tasks/schedule/self-reservation.test.ts ./src/tasks/schedule/schedule.test.ts`                                                                  | Pass: 21 tests, 108 assertions.                                                                                                                                                                                                                                                                    |
| `git diff --check`                                                                                                                                                                                                         | Passed for the isolated pin commit.                                                                                                                                                                                                                                                                |

Before committing `e59a21d0`, `bun check` passed (1,971 files) and
`git diff --check` passed. Focused `bun fmt` fixed four edited files.
The following focused lint command also passed, with no problems in seven files:

```sh
bun lint --fix test/retry-process.ts test/plan-workspaces/scheduling.test.ts test/verification-recovery/publication.test.ts src/core/native-events/hub-lifetime.test.ts test/native-provider-loop/native-server.fixture.ts test/native-provider-loop/native-provider-loop.test.ts test/native-provider-loop/native-scheduler-support.ts
```

Owned-child lifetime discriminator:

```sh
bun -e 'import { runOwnedTestProcess } from "./src/audit/wasm/owned-test-process.ts"; const result = await runOwnedTestProcess([process.execPath, "test", "--timeout", "120000", "./src/core/native-events/hub-lifetime.test.ts", "-t", "final leave cancels the pending retry and releases the retired context"], { timeoutMs: 120000, cwd: process.cwd(), forwardOutput: false }); console.log(result.stdout + result.stderr); process.exitCode = result.exitCode'
```

Passed: 1 test, 10 filtered, 6 assertions; owned child exited without a retained
process tree. This filtered run supplements, not replaces, the complete lifetime
file in the five-file run.

Logs for native diagnostic variants and the five-file run remain under ignored
`.cache/` with mode 0600. No whole-suite success is claimed by these narrower
passes. A lossless, exact assembled-suite diagnostic follows the coherent fixture
commit; its metadata and full failure inventory must remain separate from the
previous truncated receipts. Desktop/audio/private-copy qualification remains
open for Architect's separate driver.

That diagnostic has now completed: [full result and all 70 failure identities](assembled-e59a21d0.md).
It failed with 5,010 passes, 6 skips, 70 failures and 2 errors. The currently
authorized repairs passed; newly recovered failure paths need their owners.
