# Transactional startup schema consumers

`src/core/load.ts` calls `prepareDatabase()` before acquiring a core or registering
plugin hooks. `src/storage/installation/required.ts` runs the complete required
module list through `installExtensions()` in one outer transaction. Each module
keeps its existing `schema_modules` generation and installer; `tasks.user_version`
continues to be owned by the task storage migration. No second version ledger is
introduced.

## Extension contract

`SchemaInstallationExtension` in `src/storage/installation/contract.ts` is the
consumer API:

- `name`, `generation`, and `tables` declare the module already owned by
  `schemaModules`.
- `install(db)` performs only synchronous transactional DDL, data migration,
  and existing bounded-backfill setup. It does not register callbacks, subscribe
  to database changes, start workers, or call host APIs.
- `activate(repository)` is optional and is queued until the _outermost_
  installation transaction commits. Rollback discards it. It must not run
  required schema changes; any later runtime registrations belong here.

`InstallationParticipant` adapts an existing schema owner that uses the
repository-level installation methods. It participates in the same transaction.
Do not construct a long-lived runtime service as an installation participant.
Projection drains/enrollment and transition-index work are commit-aware; paced
derived backfills remain resumable and outside the structural transaction.

Review's comparison, discussion, and symbol schema owners are assembled as typed
extensions in `src/storage/installation/review.ts`. The startup producer includes
them before `acquireLazersCore`; Review RPC/UI registration remains a later
consumer. The contract tests verify both rollback/commit activation behavior and
registered reads of populated Review records.

## Upgrade operation

Use a coordinated service upgrade, not concurrent old/new writers:

1. Stop the prior LAZERS/OpenCode service process cleanly. This stops plugin
   database writers; it does not cancel native worker sessions or discard their
   worktrees, messages, or other OpenCode-owned resources.
2. Upgrade the plugin and restart the regular service. Startup checks every
   installed known generation before writing, then commits all required schema
   and version changes together before core construction.
3. If the database is newer than the installed plugin understands, or any
   migration fails, plugin load fails with the module/reason. Do not reset or
   restore the live database. Deploy a compatible build and retry startup; only
   committed state is visible.
4. Confirm normal task, trajectory, Review, audit, settings, and integration
   reads, then restart once more to check idempotence.

Prior-version processes must be stopped before migration. This release does not
promise concurrent old/new database writers. Existing native work remains
authoritative while the plugin service is stopped; do not cancel or recreate it
as an upgrade step.

## Owned-copy preservation qualification

The committed upgrade tests use synthetic data only. For installed-upgrade
qualification, make a disposable owned copy of the driver's consistent
pre-upgrade backup, migrate that copy, restart it, and run the driver's
SQL-`EXCEPT` row comparison at
`.cache/driver/030-upgrade-business-compare.ts` against the unchanged baseline.
The driver-owned script is intentionally not part of this checkout. Its current
comparison covers all 184 original tables and their original columns
(823,971 baseline rows); its unchanged-copy control returned zero differences,
and a negative control deleting one `context_receipts` row detected exactly that
row.

Expect new tables and additive columns, schema/version bookkeeping, and rows in
the explicitly allowlisted rebuildable projections to differ. Compare every
original column in every other original table: any missing, changed, or
unexplained row is a preservation failure, including rows in tables outside the
business-specific fixtures. Review the script's projection allowlist rather than
waiving a difference by table name or count. Investigate every difference;
never run the comparison against the live database or commit the private backup,
copy, receipt, or driver script. The preservation report at
`design/reviews/0.3.0-upgrade-preservation.md` records earlier control details;
the task-attached driver evidence supersedes its older 38-table scope.

`test/upgrade/fixtures/legacy-v0.2.1.provenance.md` records the genuine
published-v0.2.1 fixture builder and the absent old Review structures.
`test/upgrade/pre-release-review.test.ts` separately seeds the populated
current pre-release Review shape; it is not mislabeled as a published-version
fixture.
