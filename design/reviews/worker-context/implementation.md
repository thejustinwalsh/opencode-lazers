# LZ-312 worker context

## Boundary and decisions

Base: Architect advanced this retained attempt from `6340342c0` to `9462f2f8f`.
The delivered effective-scope model and LZ-316 source search remain their owners;
this change does not replay them or rewrite task specifications or native history.

| Source finding                                                      | Common cause                                        | Repair                                                                                                                                                                   |
| ------------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `WorkerPreparation` prompted without installing scope               | Initial and amended delivery had different owners   | Initial delivery now journals the existing `scope-instruction` effect, using the shared enforcement model and the same `lazers-scope-<attempt>` entry                    |
| Native keyed upsert left old suffixed entries                       | Stable-key migration did not reconcile older writes | Remove only keys whose **exact value, key, project, directory, session and attempt** match a recorded scope-effect payload; re-read before removal and confirm afterward |
| Worker context hook only removed delegation tools                   | Repeated readable task/map results accumulated      | Request-only projection retains the first whole task/map block and replaces later byte-identical blocks; changed blocks and source are whole                             |
| `ProjectIndex.taskContext` drops a reference absent from the worker | Explicit source delivery only tests the worker root | Following the runtime amendment, select canonical origin only for explicitly named, genuinely worker-absent paths, preserving permission and safe-read bounds            |

Scope delivery stays with the existing effect journal, lease and reconciliation.
An interrupted initial put cannot admit an unscoped prompt. A narrowing arriving
during initial delivery creates a newer intent for the same attempt; the old
reservation remains and preparation waits for that newer delivery.
Settled-but-undelivered scope is renewed when preparing the retained worker.
Cancellation still settles undelivered effects as skipped rather than waking workers.

The task source producer keeps its existing parser and source owner. Its safe-read
stage reports actual origin on delivered, deferred and unavailable paths.
Worker/index/HEAD deletions never fall back; neither do symlinks or worker denial.
Canonical access requires its own native permission. No file is copied, staged or
edited by retrieval. Unrelated canonical untracked files are not candidates.
Per-file bounds and the shared context-token budget apply across both origins;
packing/security checks run at each selected origin.

The worker projection is forward-only, not a newest-result substitution:

```text
first full task/map → identical later read → changed task + identical map
      retained              stubs                whole task + map stub
```

Appending a late update therefore cannot change an earlier prefix. No cache TTL
guess, new store or new horizon is needed. Compaction dropping the first full
copy makes the next surviving full read whole again. `lz-get-task` still returns
full current context; the projection never edits the native transcript.
The existing Architect projection and its cache horizon are unchanged.

## Evidence

`test/worker-context/continuation.test.ts` registers the production task tools and
worker hook, fetches an actual stored task, live canonical draft and frozen map,
and checks request message shapes, immutable history, late guidance/source,
compaction and full retrieval. Its worker source file exports 100 names with the
same discriminating prefix:

| Measure                                                      | Before projection | After projection |
| ------------------------------------------------------------ | ----------------: | ---------------: |
| Map-symbol occurrences                                       |               200 |              100 |
| `o200k_base` tokens, serialized request (representative run) |             2,252 |            1,402 |

Task/attempt UUIDs and fixture paths vary the measured total slightly between runs.
These are measured request tokens, not provider cache hits, billing or throughput.
The unprojected request is the before comparator; no historical result is altered.

The isolated public **OpenCode 2.4.2 Effect SDK** probe uses a scripted in-process
provider and no listener, paid inference, live bundle or private host writes.
It observes the initial entry in the first real model step, updates scope while
that step is in flight, and observes the updated native entry at the next step.
It proves lost native-removal acknowledgement recovery with a fresh adapter,
retains unrelated and user-modified entries, and checks exact legacy cleanup.
Title generation is answered separately, not mistaken for a worker step.
The parent owns and terminates the probe process and removes its isolated data.

The runtime-wired scope tests also cover initial-delivery restart and narrowing
during initial delivery. Existing scope tests retain their original assertions,
now distinguishing the initial effect from amendments and selecting the exact
attempt rather than the first/last effect of another worker.

`source.test.ts` invokes registered submission and fetch tools over distinct
canonical/worker roots. It verifies initial and amended root-only untracked
references, worker-copy precedence, both denied origins, canonical deletion,
staged/index worker deletion, unrelated untracked drafts, symlink ancestors,
confidential names, binary/size/token limits and truthful deferral origins.
Test commits use the configured Git identity/signing, not invented authors.

## Commands actually run

All commands used the committed toolchain. Local dependencies initially lacked
`shell-quote`; `bun install --frozen-lockfile` installed the locked dependencies
(101 packages, one blocked postinstall; no dependency-file change).

| Command                                                                                                                                                                                                                                                                        | Observed result                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun test --timeout 120000 src/runner/context-stubs.test.ts src/runner/runtime-scope.test.ts src/tasks/instructions.test.ts src/context/tools.test.ts src/runner/native.test.ts src/runner/scope-narrowing/narrowing.test.ts`                                                  | Before install: 108 pass, 2 loader errors (`shell-quote`). After install: 138 pass                                                                                                                                                                                                                                                    |
| `bun test --timeout 120000 ./test/worker-context/ src/runner/native.test.ts src/runner/roles.test.ts src/runner/scope-narrowing/narrowing.test.ts`                                                                                                                             | First: 77 pass, 2 fail (probe FK fixture and legacy-key expectation). Both repaired                                                                                                                                                                                                                                                   |
| `bun test --timeout 120000 ./test/worker-context/native.test.ts src/runner/native.test.ts`                                                                                                                                                                                     | 64 pass, 1 fail (probe called nonexistent `repository.save`; changed to `insert`)                                                                                                                                                                                                                                                     |
| `bun test --timeout 120000 ./test/worker-context/native.test.ts`                                                                                                                                                                                                               | Probe debugging: undefined activation context, six terminated 60-second runs, then two initial-step assertion failures. Cause: title requests were counted as worker requests, provider assertions triggered native retries. Fixture now distinguishes title requests and asserts after native completion. Final isolated run: 1 pass |
| `bun test --timeout 120000 ./test/worker-context/ src/runner/native.test.ts src/runner/roles.test.ts src/runner/scope-narrowing/narrowing.test.ts src/runner/runtime-scope.test.ts src/tasks/instructions.test.ts`                                                             | 112 pass before journal refinement                                                                                                                                                                                                                                                                                                    |
| `bun test --timeout 120000 ./test/worker-context/ src/runner/runtime-scope.test.ts src/runner/scope-narrowing/narrowing.test.ts src/runner/runtime.test.ts src/runner/runtime-retained-repair.test.ts`                                                                         | 81 pass, 8 fail after introducing initial effects (older tests selected/counting the amendment as the only effect); assertions updated to preserve their original behavior check                                                                                                                                                      |
| `bun test --timeout 120000 ./test/worker-context/ src/runner/runtime-scope.test.ts src/runner/scope-narrowing/narrowing.test.ts src/runner/runtime.test.ts`                                                                                                                    | 57 pass, 1 fail (selected another attempt's initial effect); selection bound to the tested attempt                                                                                                                                                                                                                                    |
| `bun test --timeout 120000 ./test/worker-context/ src/runner/scope-narrowing/narrowing.test.ts src/runner/runtime-scope.test.ts src/runner/runtime.test.ts src/runner/native.test.ts src/runner/roles.test.ts src/runner/context-stubs.test.ts src/tasks/instructions.test.ts` | 161 pass                                                                                                                                                                                                                                                                                                                              |
| `bun check`                                                                                                                                                                                                                                                                    | First failed on optional scope arrays; normalized them. Later passed                                                                                                                                                                                                                                                                  |
| `bun check && git diff --check`                                                                                                                                                                                                                                                | Passed at intermediate keyed-context checkpoint                                                                                                                                                                                                                                                                                       |

Additional source-path checks:

- `bun test --timeout 120000 ./test/worker-context/source.test.ts src/context/tools.test.ts`:
  fixture repairs produced three runs of 7 pass/3 fail (empty guidance,
  non-UUID attempt, invalid native session ID), then 9 pass/1 fail (empty
  advice arrays). After repairs: 10 pass.
- `bun test --timeout 120000 ./test/worker-context/source.test.ts src/context/tools.test.ts && bun check`:
  10 pass; types passed, including staged/index deletion coverage.
- `bun fmt src/context/index.ts src/context/task-source-origin.ts src/context/task-sources.ts src/context/task-source-instructions.ts src/tools.ts test/worker-context && bun lint --fix src/context/index.ts src/context/task-source-origin.ts src/context/task-sources.ts src/context/task-source-instructions.ts src/tools.ts test/worker-context && bun check && bun test --timeout 120000 ./test/worker-context/ src/context/tools.test.ts`:
  formatting/lint/types passed; 16 tests passed.

Changed-file `bun fmt` and `bun lint --fix` also passed; runtime owns the declared
acceptance pipeline after completion. No build/reload or full pipeline is claimed.

Final coherent-result checks:

- `bun test --timeout 120000 ./test/worker-context/ src/runner/context-stubs.test.ts src/runner/runtime-scope.test.ts src/runner/scope-narrowing/narrowing.test.ts src/runner/native.test.ts src/runner/roles.test.ts src/runner/runtime.test.ts src/runner/runtime-retained-repair.test.ts src/tasks/instructions.test.ts src/context/tools.test.ts test/context/search/search.test.ts`:
  **219 pass, 0 fail**. This includes retained-worker recovery, the delivered
  effective-scope regressions and source-search authority isolation.
- After replacing two full effect-history reads with the exact latest scope-effect
  query and removing an unused private argument:
  `bun fmt src/runner/commands-scope.ts src/runner/scope-narrowing/preparation.ts && bun lint --fix src/runner/commands-scope.ts src/runner/scope-narrowing/preparation.ts && bun check && bun test --timeout 120000 ./test/worker-context/scope.test.ts src/runner/scope-narrowing/narrowing.test.ts && git diff --check`:
  **format/lint/types/diff passed; 15 tests passed**.

## Audit and limits

Read durable baseline `b11ba117-be77-4922-a225-a3cedbe3abe7`, including native
delivery and context-stub findings. Existing complexity in `native.ts` and
`stubSuperseded` is inherited, not suppressed; new behavior is modular and reuses
the existing tool-call classifier. Runtime records the follow-up scan.
The inherited unused `plan` local in `src/runner/runtime.test.ts` was reported by
changed-file lint; it is unrelated to scope delivery and was left unchanged.

- The native entry API has no conditional remove: an immediately preceding
  read protects observed user changes, but cannot provide a cross-process CAS.
- Projection recognizes successful readable `lz-get-task` results from direct
  calls or single-tool Code Mode programs. Mixed programs, structured responses,
  native/user text and source blocks are deliberately left alone.
- The SDK probe establishes native delivery, not a live provider's cache hit rate.
- Canonical fallback is confined to named task/advice references. Repository maps,
  source search/expansion and package inventory keep their existing authorities.

## Retained policy repair

Preserved candidate `04efd7904` in the assigned workspace. Reproduced the policy
failure with `bun scripts/check-unbounded-reads.ts` (exit 1): the bounded latest
scope-effect query still used `SELECT *`. It now selects only `id,state,receipt`
and types that projection explicitly. Attempt/plan filtering, row ordering,
single-row limit and native-confirmation semantics are unchanged; no allowlist
or ownership change was needed.

Read current durable baseline `c184274e-1345-423d-8429-36645a42ec1d` for this
helper. Its existing function-size finding is unchanged by the projection repair.
Runtime owns the follow-up audit and full acceptance pipeline.

| Command                                                                                                                          | Result                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `bun scripts/check-unbounded-reads.ts && git diff --check`                                                                       | Passed; 201 existing listed reads, 0 todo                                                          |
| `bun test --timeout 120000 ./test/worker-context/ src/runner/scope-narrowing/narrowing.test.ts src/runner/runtime-scope.test.ts` | 40 pass, 0 fail; restart/lost acknowledgement, narrowing reservation and native SDK probe included |
| `bun check`                                                                                                                      | Passed; 1,885 files                                                                                |

The continuation probe measured 200 → 100 map-symbol occurrences and
2,244 → 1,400 serialized-request tokens in this run. No external setup, live
bundle replacement, service mutation or reload was performed for this repair.

## Fallow repair in retained workspace

Preserved `3611798a2` and the earlier implementation/policy repair. Read durable
baseline `9e6e908e-dafb-4dfb-92da-eaf0204971ff`. The unfiltered
`lz-fallow-audit({})` reproduced **58 errors, 119 warnings** against `6340342c0`.
That range includes 546 changed files, including unrelated Automata, planning,
recovery and model commits preceding `04efd7904`. This repair does not rewrite
that history or silently waive those findings; the attribution/scope mismatch
was reported to Architect.

| Finding in this task's boundary          | Repair and preserved behavior                                                                                                                              |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `namedReferences` nesting                | Extract range validation; repeated valid ranges accumulate, invalid ranges are ignored without dropping the named path                                     |
| `hostSessionView` nested clock selection | Extract the existing clock rule; Architect uses model activity (including zero), other/missing agents use positive native lifecycle activity               |
| `taskInstructions` scope branching       | Extract amendment parsing and scope rendering into `instruction-sections.ts`, still using the enforcing scope model and byte-identical authorization prose |
| Unused `authoredEditScope` export        | Keep the sole internal caller; make the helper private                                                                                                     |

The scope renderer now owns the scope section as one unit instead of splitting
its parsing and prose across the general task renderer. No new state, storage,
execution loop, suppression, host call or permission was added. Added tests cover
malformed amendments, repeated/invalid source ranges and both activity clocks.
The source-range repair touches `src/context/task-sources.ts` outside the listed
existing-file scope because this task introduced that helper and its audit error.

Checks run in this repair, using the existing installed dependencies and Git
identity/signing; no new external setup:

```sh
bun test --timeout 120000 ./test/worker-context/ src/tasks/instructions.test.ts src/runner/native.test.ts src/runner/native-session-activity.test.ts src/runner/scope-narrowing/narrowing.test.ts src/runner/runtime-scope.test.ts
```

Passed: **127 tests, 0 failures**. Native SDK delivery/restart and scope reservation
tests passed. Continuation probe: **200 → 100 occurrences; 2,258 → 1,409 tokens**.

```sh
bun fmt src/context/task-sources.ts src/runner/native.ts src/runner/native-session-activity.ts src/runner/native-session-activity.test.ts src/runner/scope-narrowing/model.ts src/tasks/instructions.ts src/tasks/instruction-sections.ts src/tasks/instructions.test.ts test/worker-context/source.test.ts && bun lint --fix src/context/task-sources.ts src/runner/native.ts src/runner/native-session-activity.ts src/runner/native-session-activity.test.ts src/runner/scope-narrowing/model.ts src/tasks/instructions.ts src/tasks/instruction-sections.ts src/tasks/instructions.test.ts test/worker-context/source.test.ts && bun check && git diff --check
```

Formatting/lint passed; types failed because the extracted activity helper initially
required an agent although native sessions may omit it. The trailing diff check
did not execute. Fixed the parameter type and added a missing-agent case.

```sh
bun check && git diff --check && bun test --timeout 120000 src/runner/native-session-activity.test.ts
```

Passed: types (1,888 files), diff check, **7 tests, 0 failures**.

Focused `lz-fallow-audit` over the nine changed source/test paths returned
**0 errors, 3 warnings**. The warnings in `assertOwnedWorker`,
`workerObservation` and native `session` are retained: this repair does not
change those functions, and their owning lifecycle work is outside this change.
The SDK fixture's pre-existing estimated-complexity warning is also retained;
splitting that probe is not needed for the demonstrated behavior.

**Unresolved:** 54 errors from the unfiltered audit lie outside this repair's
boundary. Architect must resolve their ownership/scope; no other subsystem was
refactored and no audit configuration/base was changed. Runtime owns subsequent
acceptance checks and the durable follow-up scan.
