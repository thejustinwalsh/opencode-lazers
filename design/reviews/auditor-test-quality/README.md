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

## Independent review repairs

Each item was reproduced by a failing regression in
`test/auditor-test-quality/review-repairs.test.ts` before it was fixed.

| Defect (reproduced)                                                                                                                                          | Repair                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tests import a checked-in build (`dist/limit.js`). Coverage was `unavailable`, every trial passed, and the run said `complete`, ratio 0, all survivors weak. | `complete` now also requires measured execution. With coverage `unavailable` the run is `incomplete`, the ratio is null, `weak` is empty, and the raw survived outcomes are kept.                                                                                                                                          |
| `lines: {"./src/limit.ts": …}` with `files: ["src/limit.ts"]` missed the key in the module and mutated the whole file.                                       | `canonicalScope` gives files and filter keys one spelling (`ScopedSourceFiles.canonical`). It refuses unmatched keys, duplicates, reversed ranges and `..` paths before a run starts. A range past the end of the file interrupts the run before any test.                                                                 |
| Interrupting the registered tool's Effect returned at once; the run was still `collecting` and its worktree still present.                                   | `settledOnInterrupt` (`Effect.callback`) aborts the run and waits for its `finally`. A cancelled command now raises cancellation instead of counting as a failed baseline or a kill. After the interruption returns, the run is `interrupted`, sources are restored, the worktree is removed and the test process is gone. |
| A worktree that could not be removed still left a `completed` run.                                                                                           | Failed restore or removal finishes the run `interrupted` with `cleanup incomplete`. Outcomes stay stored.                                                                                                                                                                                                                  |

A `workspace` section (worktree, HEAD, command) is stored as soon as the
worktree exists, before any test runs.

## Architect review repairs

- **Process-cleanup facts were lost.** A cancelled receipt was thrown away
  before its process-cleanup facts were saved. An unsettled one was only
  classified, and cleanup then reset and removed the worktree under a writer
  that might still be running.
  - Every cancelled or unsettled `runCheck` receipt is now stored first as a
    `process:<id>` section. It keeps the command, times, exit code, stop cause,
    `processCleanup` (state, capability, root PID, detail) and the phases.
  - If `checkResourcesSettled` is false, or `runCheck` throws after launch,
    trials stop. The worktree, its instrumented sources and the receipts are
    kept and listed under `lifecycle.retained`.
- **Summaries were final before cleanup.** Mutation and kill-matrix sections
  are now stored after cleanup. A failed restore or removal, or unsettled
  processes, give `status: "incomplete"`, `detectedRatio: null` and the
  failure in `cleanup`. Raw outcomes and measured coverage are kept.
- **Symlink aliases.** Two requested paths that resolve to one real file are
  refused before instrumentation.

The uncertain-cleanup regression runs the real check and then sets the
uncertain process-group outcome on the receipt; no test can produce that OS
state safely. The real registered-tool cancel test still proves settled
cleanup.

Later fixes, each reproduced first (four trials ran instead of one, and the
late cancel gave a complete ratio):

- If storing a `process:<id>` section failed, the command was never marked
  unsettled. The trial loop treated the error as an ordinary failure and went
  on launching, and final cleanup reset and removed the worktree. The command
  is now marked unsettled in memory before any history write. A storage
  failure is added to the stop error, so trials still stop and the worktree
  and receipt file are kept.
- A cancel that arrives after the last trial now finishes the run
  `interrupted`, with `incomplete` summaries and `detectedRatio: null`. Raw
  outcomes and the reason (`interrupted`) are kept.

## Crash and reload limits

- A service crash or reload during a run leaves the run `collecting`. It may
  also leave its worktree under `<root>.worktrees/test-quality-<run>`, with
  instrumented sources and possibly running test processes (they run detached
  in their own process group). No startup recovery claims these. The
  `workspace` section names the path; removing it is manual, through the
  native worktree API.
- `lz-get-audit` documents that a `collecting` run has only its saved
  results. Its scanner may be gone.
- An interrupted tool call is settled before it returns, as shown by the regression. A
  killed service process cannot run that cleanup.
- A run with unsettled test processes keeps its worktree and receipts on
  purpose. The `process:<id>` sections name the process group. Ending it and
  removing the worktree is manual. The audit never signals a recorded PID
  later, because the PID may have been reused.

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
