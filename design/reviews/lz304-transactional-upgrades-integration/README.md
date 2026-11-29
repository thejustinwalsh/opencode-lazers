# LZ-304 transactional upgrades: integration review

- Task: LZ-304 `8ee8f271-be52-4e52-bbf6-d5f1e5b381c2`, plan `f7d01fc6-3553-4c09-8b21-8eb048d122b3`,
  attempt `a5a3a986-a5d0-4c9e-be44-576535ad8585` (accepted).
- Original candidate: `426724cd3565007c85e0b7a003ddc5f8f9a578b6`, a signed merge of main `23d77dac7` with
  source `1ac5ab764` (based on `d5138a19`).
- Final candidate: the report commit on top of the parent's main synchronization `85ef08bef`, which
  includes fix `2efc547c5`.
- Worktree: `opencode-lazers.worktrees/lz304-integration-review`. Nothing was merged into main or pushed,
  no live or private database was touched, and no listening server was started.

## Load invariant

```
prepareDatabase (waitForWriteLock)
  └─ installExtensions
       preflight: schema_modules generation > supported  → throw before any write
       installationTransaction (one BEGIN IMMEDIATE; nested atomics are savepoints)
         storage-base → runtime-storage → core-projections → repository-snapshots
         → verification-state → models → audit-history → code-review{,-discussions,-symbols}
       commit → publish once-keys → run afterCommit activations
  └─ overview defaults, presence
acquireLazersCore  (core installers find current markers and published keys: no DDL)
```

What I checked:

| Claim                                                                                   | Evidence                                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| All required modules are current before core starts                                     | Probe: after `prepareDatabase` on a fresh database and on the v0.2.1 fixture, every `schemaModules` entry has its declared generation and `schemaDrift()` is empty.                                                                                                                                                             |
| Core construction does no late migration                                                | Probe: `prepareDatabase` on the upgraded v0.2.1 fixture, then `acquireLazersCore` while another connection holds `BEGIN IMMEDIATE`. Construction succeeded and `sqlite_master` did not change. A fresh-database variant already exists in `load-busy.test.ts`.                                                                  |
| Savepoint release is not treated as outer commit                                        | `connectionTransaction` merges a child frame's callbacks and once-keys into its parent. It publishes them only when no parent frame remains. A rolled-back child frame is dropped.                                                                                                                                              |
| No leftover once/WeakSet state after rollback                                           | Once-keys stay in the frame until commit. The retained-verification `WeakSet` was removed. `registerLifecycleTransitions` caches only a SQL function. `keysReady` caches only `keyed`, which installation never writes.                                                                                                         |
| Projection drains, schedule enrollment and transition indexes wait for the outer commit | `afterCommit` is used in overview, task-events, schedule and `RunnerStore`. `installing` skips drains inside the installation transaction; queued rows stay in the database for later drains.                                                                                                                                   |
| Generation-2 capacity merge                                                             | `installDelegatedAgentCapacitySchema` matches main's generation-2 DDL (`root_key` column, ALTER and root-queue index). `schemaModules` is unchanged at generation 2. Current imports and the project-scoped `backfillQueuedRootKeys` stay in `initialize()` (core runtime, not installation). Hierarchical capacity tests pass. |
| The six authorized source divergences stay schema-only                                  | Decision projection: skip a current generation. Handoff, retained verification, probes and resources: export installers and rename. Capacity: extract DDL. None adds capacity, custom-agent or review behavior.                                                                                                                 |
| Live-generation reload handoff                                                          | `reload.test.ts` and `load-busy.test.ts` pass. The frame fields on `SharedEntry` are optional, so an entry created by an older code copy still works. Concurrent old/new writers are not supported, as the contract states.                                                                                                     |

## Fixture provenance

- I rebuilt `legacy-v0.2.1.sqlite` from `git archive v0.2.1` (commit `74ccd4a6`) with the committed
  builder. `sqlite3 .schema` and the full `.dump` match the committed file exactly. The file has
  `user_version=10`, 147 tables and no `code_review_*` tables, and the test asserts these absences.
- The pre-release Review fixture is seeded through current stores and is labeled that way. It is not
  presented as historical.
- Additional real pre-release check (ad hoc, not committed): I seeded the same Review/integration/audit
  records with main `23d77dac7` code, then loaded and released a full main core. I upgraded a copy with
  the composition's `loadLazersCore` twice. All 167 original tables survived, and the comparison covered
  every original column with SQL `EXCEPT` in both directions. The only differing rows are runtime
  bookkeeping that any core restart rewrites: the `lazers_project_paths` last-seen time, `runner_leases`,
  `scheduler_project_status` and the `trajectory_effort_dirty`/`transcript_meta_dirty` queues. Nine
  `schema_modules` rows were added, because main never recorded these modules: recovery-handoff,
  context-repository-snapshots, verification-resources, verification-probes, retained-verification,
  model-sources, model-decision-views, model-decision-projection and observability. The second load
  changed nothing further.

## Findings and actions

1. **Fixed: a transition-index activation failure was swallowed and became an unobserved rejection.**
   `RunnerStore` called `repository.afterCommit` inside a `new Promise` executor. With no open frame,
   for example when the core or a test constructs the store directly, the activation ran synchronously
   inside the executor. A synchronous `ensureTransitionIndexes` failure, such as a busy or failed
   index-planning transaction, rejected the promise instead of failing construction, and nobody awaits
   that promise. On main the same failure threw from the constructor. Red-first test:
   `src/runner/store-transition-activation.test.ts` ("an immediate transition-index failure fails
   store construction" failed on the original candidate). Fix in `src/runner/store.ts`: use
   `Promise.withResolvers`, register the activation outside the executor, rethrow, and mark the promise
   observed. The post-commit installation path still fails the load and rejects the store's promise
   (second test). Commit `2efc547c5`.

No other defects were shown. Observations I left alone:

- `installRuntimeSchemas` runs `installScheduleTriggers` on every startup, which drops and recreates
  the triggers. This rewrites no data, and main's `prepareDatabase` already took the write lock on
  every load through `openProjectionState`, so it is not a regression. It could be gated on
  `scheduleTriggersDiffer`.
- Decision projection and model evidence no longer rerun their idempotent installers on every process
  start once their markers are current. A table dropped outside LAZERS while its marker stays current
  is therefore not repaired, which matches the advisory `schemaDrift` policy everywhere else.
- If a post-commit activation fails, its once-keys are already published, for example the
  fingerprint backfill. The next process resumes it, and readers compute missing fingerprints on demand.
- The genuine v0.2.1 fixture has a running plan but no integrated plan. Integrated history without
  manufactured reviews is covered only by the pre-release fixture and the ad hoc main-built comparison.
  Adding an integrated v0.2.1 plan would mean regenerating the binary with the release builder.

## Checks (final tree)

| Command                                                                                                                                                                                                                                                                                                                   | Result                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `bun run verify && git diff --check`                                                                                                                                                                                                                                                                                      | exit 0 (no type errors; formatter made no changes)             |
| `bun test --timeout 120000 src/storage/installation/ test/upgrade/`                                                                                                                                                                                                                                                       | 8 pass                                                         |
| `bun test --timeout 120000 src/storage.test.ts src/storage-contention.test.ts src/task-changes.test.ts src/core/load-busy.test.ts src/core/reload.test.ts src/runner/store.test.ts src/runner/task-fingerprints.test.ts src/projections/owner.test.ts`                                                                    | 79 pass                                                        |
| `bun test --timeout 120000 src/code-review/analysis/registered-rpc.test.ts src/code-review/integrations/ src/code-review/discussions/ src/code-review/symbols/`                                                                                                                                                           | 45 pass                                                        |
| `bun test --timeout 120000 test/delegated-capacity/ src/runner/delegated-agent-capacity.test.ts test/plan-workspaces/ src/runner/native.test.ts src/runner/runtime-cleanup.test.ts`                                                                                                                                       | 120 pass                                                       |
| `bun test --timeout 120000 src/models/ src/verification/ src/recovery/handoff/ src/runner/retained-verification/ src/projects/ src/events/ src/tasks/schedule/ src/context/ src/managed-usage/ src/runner/store-transition-activation.test.ts src/runner/transition-indexes.test.ts src/runner/identity-backfill.test.ts` | 739 pass                                                       |
| `bun run build:server`, `bun run build`                                                                                                                                                                                                                                                                                   | exit 0; GUI bundle evaluates without a renderer process global |

The retained-history and owner suites ran before the fix. The fix touches only `RunnerStore`
construction, and both suites construct stores, so the owner run included the new test after the fix.
I reran the startup, upgrade and composition suites after the fix.

### Main synchronization `85ef08bef`

Parent merged main `3db999a81` into this checkout as signed `85ef08befcb39cb55fab0d9d2f2f30c523eb67bd`. That
merge brings in the installed dependency native-binary package check and memory-lifetime fixes for
host-source, paged-stream, Review session and highlighter. I found no defect and changed no source.
Checks on `85ef08bef`:

| Command                                                                                                                                                                     | Result                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `bun test --timeout 120000 src/code-review/analysis/registered-rpc.test.ts src/code-review/integrations/ src/code-review/discussions/ src/code-review/symbols/`             | 45 pass (now after `2efc547c5`)                                   |
| `bun test --timeout 120000 src/streams/ src/code-review/ui/paged-stream.test.ts src/code-review/ui/session.test.ts src/code-review/ui/loading/highlighter-recovery.test.ts` | 175 pass                                                          |
| `bun test --timeout 120000 src/storage/installation/ test/upgrade/ src/core/load-busy.test.ts src/core/reload.test.ts src/runner/store-transition-activation.test.ts`       | 17 pass                                                           |
| `bun run verify`                                                                                                                                                            | exit 0 (no type errors)                                           |
| `git diff --check`                                                                                                                                                          | exit 0                                                            |
| `bun run build:server`                                                                                                                                                      | exit 0                                                            |
| `bun run build:gui`                                                                                                                                                         | built; the GUI bundle evaluates without a renderer process global |

Audits (advisory): before `7b63b4a0-364b-4cc8-9fbc-fd036828d7f2`, after
`76544074-3f26-4531-8681-cc5c134f7cdc`. `lz-fallow-audit` on the changed files reports pass and
clean; the listed complexity findings in `src/runner/store.ts` were already in the file.

## Root's next cases

Regular service, after the Architect integrates:

1. Stop the prior service and start it on the build. Confirm load succeeds and the regular project's
   tasks, trajectories, Review comparisons/discussions, audits, settings and integrated plans read
   normally.
2. Restart once more and confirm `schema_modules.installed_at` does not change.

Owned copy:

1. Upgrade an owned copy of the private backup and run the driver's all-table `EXCEPT` comparison. Expect
   only the module rows listed above, new tables/columns and allowlisted projection/runtime bookkeeping.
2. Inject a future generation in a copy and confirm load fails with the module name and no other
   commits.
3. Confirm that LZ-305's integration-review module adds itself as a `SchemaInstallationExtension` in
   `requiredDatabaseSteps` with a `schemaModules` entry.
