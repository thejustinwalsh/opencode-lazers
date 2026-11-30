# Auditor test quality — mutation, measured coverage and kill matrix

Completes step 3 of [Auditor tooling](../../auditor-tooling.md).

## Cause

Before this change, `lz-fallow-report` ran static sections only. The vendored
`fallow-mutation` crate was in `vendor/` but no binding exposed it. No tool ran
project tests against mutants, and history had no section for coverage or
weak tests. The prototype in the design proved a custom fixture only.

## What runs

```text
lz-test-quality(files, lines?, operators?, checkID?, maxMutants)
  └ native worktree at checkout HEAD     (ProofWorkspace → runtime.host.worktree)
     ├ staticReach      test files importing each source (import text, not execution)
     ├ proven installs  runnableInstall(active profile)
     ├ baseline         profile verify command via runCheck — must pass, else no score
     ├ mutate           fallow.wasm `mutate` op on the analysis worker (read-only preopen)
     ├ ScopedSourceFiles.write  existing files inside the worktree only; originals kept
     ├ instrumented baseline    LAZERS_FALLOW_HITS → measured reached mutants
     ├ trials           one per reached mutant, LAZERS_FALLOW_MUTANT=<id>
     └ finally          restore → checkout/clean → non-forced remove → lifecycle section
```

The runtime that activates mutants is defined inside each instrumented file. It
follows Fallow's prelude and reads the environment. The project's own command,
config, setup and mocks run unchanged, with no preload or runner flag. There
is no in-process runner and no native mutator.

| Section       | Basis                                                                     |
| ------------- | ------------------------------------------------------------------------- |
| `mutation`    | killed, survived, uncovered, timeout, not-run, incomplete; advisory ratio |
| `coverage`    | measured: sites the instrumented baseline executed                        |
| `staticReach` | relative imports in test files; not execution                             |
| `killMatrix`  | failing tests per kill; weak = executed survivors; redundancy candidates  |
| `lifecycle`   | worktree, restored, tracked changes after restore, removed                |

A failed baseline stores no ratio, and no mutant runs. Incomplete trials, a
mutant over `maxMutants` or a skipped file also mean no ratio. Redundancy is
reported only when trials are complete and every kill names its failing tests.

## Measurements

Existing project suite, unchanged: `src/panel-error.ts` with
`bun test --timeout 120000 ./src/panel-error.test.ts`. The run used a
disposable worktree at HEAD and took 4,287 ms wall time end to end.

| Mutants | Killed | Survived | Uncovered | Timeout | Reached (measured) | Ratio |
| ------: | -----: | -------: | --------: | ------: | -----------------: | ----: |
|      61 |     48 |       10 |         3 |       0 |                 58 | 0.787 |

All 48 kills had test names; both tests kill different sets, so there were no
redundancy candidates. Every survivor is weak-test evidence. Six are on line 2,
the `object()` guard: no test passes `null` or an array. Three are on line 25:
`<=`→`<`, `>=`→`>` and `>=`→`==` survive, so no test hits a boundary value.
Restore, cleanup and `git status` of the checkout matched before and after.

Before: no tool, so none of these numbers existed.

Checks: `bun test --timeout 120000 ./test/auditor-test-quality/` ran 12 tests
in 34 s. The suite covers end to end, a failing baseline, cancel, timeout,
qualification, scoped writes and parsing. `src/audit/` ran 163 tests, and all
passed.

## Remaining limits

- Static reach reads direct relative imports only. Aliases, package imports
  and transitive reach are not attributed.
- Test names are parsed from Bun, Vitest, Node spec and TAP output. A kill in
  another format, or in output past the 32 KiB capture, is unattributed. Redundancy
  then stays `not-established`.
- Measured coverage needs `process.getBuiltinModule` (Bun, Node ≥ 22.3) in
  the test process. Without it, coverage is `unavailable` and every selected
  mutant is trialed.
- The trial limit is `max(30 s, 3 × instrumented baseline + 10 s)`. This
  limit is required to tell a timeout from a kill, and it applies only to
  mutant trials.
- Without proven profile installs, the worktree has no `node_modules`. Suites
  that import dependencies fail their baseline and are reported that way.
- Not yet observed in the regular Desktop session. That needs a server build,
  then a reload by the Architect.
