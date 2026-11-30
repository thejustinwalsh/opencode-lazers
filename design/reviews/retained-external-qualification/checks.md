# Verification record

All commands ran in the native-created
`/Users/tjw/Documents/ChatGPT/opencode-lazers.worktrees/retained-external-qualification`,
based on committed main `66531fdedec66997b02ab1bbc81f21566d6e58e3`.
OpenCode's public `worktree.create` received the canonical project ID/root,
explicit `.worktrees` parent, exact base commit and name; its returned directory
was used unchanged. No convenience creator or manual Git worktree creation was
used for this implementation checkout.

Toolchain: installed Bun `1.4.4-canary.1 (da867c60b)` (reports `bun --version`
as `1.4.4`), matching the committed package manager/CI family. The native checkout
already had dependencies; no manual dependency installation, home configuration
or exported environment variable was required. Tests create their own temporary
HOME/database/repositories and restore the environment. No live LZ-294 control,
paid inference, root edit/build, service reload or Desktop launch occurred.

## Final coherent checks

```sh
bun fmt src/runner/retained-verification-execution.ts && bun test --timeout 120000 src/runner/retained-reverify.test.ts src/runner/plan-commands.test.ts src/runner/lifecycle-machines.test.ts src/runner/lifecycle-dead-ends.test.ts src/runner/adopted-descendant.test.ts
```

**Pass:** 94 tests, 0 failures, 1,637 assertions across five files (125.75 s).
This includes all 14 new external-qualification cases and the normal retained,
plan-command, lifecycle and adoption checks. The shell moved the still-running
check to the background at 120 s; it completed normally, not as a timeout failure.

```sh
bun run verify && git diff --check
```

**Pass:** automatic formatting/lint, bounded-read guards, typecheck of 1,862
files, and whitespace check. Existing lint warnings remain, including the
preexisting type-only `RetainedVerificationCheckSchema` value; no new suppression.

## Red-first and diagnostic runs

These were development failures, not intermittent final results. Counts below
are passing/failing tests, in execution order. Each exact filter is recorded
separately; the final broader pass does not erase these results.

```sh
bun test --timeout 120000 src/runner/retained-reverify.test.ts -t 'paused READY task qualifies'
```

1. **0/1:** fixture bootstrap failed on missing `runner_integration_reviews`.
   Fixed the fixture with the existing installation extension.
2. **0/1, initial product regression:** registered command rejected
   `externalPredecessor` as an unrecognized key, before implementation.
3. **0/1:** product accepted the node and ordinary combined plan while retaining
   the failed attempt, but the test's existing plan-wait helper incorrectly
   required every historical attempt to be accepted. Replaced that test wait
   with plan acceptance plus explicit failed-history preservation assertions.
4. **1/0:** registered-command success, 16 assertions.

```sh
bun test --timeout 120000 src/runner/retained-reverify.test.ts -t 'external retained|paused READY'
```

1. **1/9:** new fixture wrote an undefined optional protected scope into a task
   fingerprint; changed it to omit the absent property.
2. **9/1:** concurrent-attempt race setup violated the task/attempt-number unique
   key; corrected the synthetic attempt number.
3. **12/1:** that race setup then violated the plan/task foreign key; bound the
   simulated competing attempt to the correct existing node.
4. **13/1:** profile test supplied invalid `install: []`; omitted the optional
   install field, using the actual profile schema.

```sh
bun test --timeout 120000 src/runner/retained-reverify.test.ts -t 'external retained qualification rejects concurrency'
```

**1/0**, four assertions after correcting the race fixture.

```sh
bun test --timeout 120000 src/runner/retained-reverify.test.ts -t 'external retained qualification survives restart'
```

**1/0**, eight assertions after correcting the profile fixture.

```sh
bun run verify
```

Initial run **failed** only on TS2683: the preparation-race spy's `this` needed an
explicit `RetainedVerificationPreparation` annotation. Fixed it, then ran:

```sh
bun fmt src/runner/retained-reverify.test.ts && bun check && git diff --check
```

**Pass**, no type errors in 1,862 files. The later complete verification command
also passed as recorded above.

## Durable Fallow history

Both requested scans completed and were read through `lz-get-audit`:

| Phase                          | Durable run                            |
| ------------------------------ | -------------------------------------- |
| Baseline                       | `6f3cafd8-5fba-4307-9936-47bdac962443` |
| Follow-up (linked to baseline) | `32a2e1f7-1d15-4ce3-a673-5f06cb30aa10` |

Dead-code issues remain 43; duplicated lines remain 24; over-threshold functions
remain 1,052. The new external-candidate module has no unused exports or
over-threshold functions. Reusing live authority at publication reduced that
existing callback's cyclomatic complexity from 36 to 23. Existing preparation
complexity rose from 55 to 67 and live-binding complexity from 20 to 22 for the
explicit external branch; these remain visible rather than suppressed. Wider
runner decomposition is outside this recovery. Scores are not acceptance.

The original candidate's reported mapping/trajectory before/after counts were
not rerun here and are not claimed as this change's verification or live task
acceptance. Architect still owns integration, activation and the real retained
call documented in [README.md](README.md).
