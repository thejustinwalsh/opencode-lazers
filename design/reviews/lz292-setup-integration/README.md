# LZ-292 setup summary integration review

Auditor review of the composed candidate `d2d32238e`, a signed merge of main `49d7c00bf` and the
original LZ-292 candidate `757de8286`. It ran in the native worktree
`/Users/tjw/Documents/ChatGPT/opencode-lazers.worktrees/lz292-integration-review` (route
anthropic / claude-opus-5-5, Auditor). The original task `0e4b60b6` and attempt `531099e0` were
not touched.

## Findings and actions

| #   | Finding                                                                                                                                                                                                                                                                                                                                                                | Consequence observed                                                                                                                                                                                                                    | Action                                                                                                                                                                                                                                                                                                                                                      |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The `project-overview` schema generation goes from 1 to 2, which reinstalls the module. `installProjectOverviewSchema` drops `project_presence` along with the derived tables. Presence is live runtime state, not derived data. A reload builds the new core before it disposes the old one, so `acquirePresence` sees refcount > 0 and does not write the row again. | Red test: after a core holds a root, reinstalling generation 2 left `project_presence` empty. On the first start after the upgrade within a live process, Projects would show loaded projects as not loaded until the process restarts. | Rows are copied into a temp table before the drop and restored after the tables are recreated (set-based SQL; no unbounded `.all()`). Derived rows still come from the projection owner's existing backfill. Regression: `test/projects-settings/setup-summary-upgrade.test.ts`. It fails without the fix, and runs startup twice to cover repeated starts. |

Reviewed without change:

- **Stream boundary:** `projects.setup` reads only `project_overview`, is keyed by `key`, and filters to one registered key. An unknown key returns zero rows, an unknown source returns `stream_failed`, and A/B updates stay isolated (registered-transport test).
- **Profile states:** `invalid-unreadable` keeps its revision and proof evidence, using the same `parseProfile` rule as `toRevision`. The existing `profile_state` / `profile_revision` list fields keep their meaning: an invalid profile reads as `none`.
- **Proof counts:** the primary key is `(revision_id, command_key)`, so each command counts once per revision. The date is `MAX(ran_at)`. The new `lazers_profile_proofs` trigger queues the owning project.
- **No sensitive data:** the stored row holds only state, revision, date and counts. There is no payload, command, environment, source filter or output tail.
- **Detail reads unchanged:** `projects.revisions` and `projects.proofs` are as before.
- **Consumer contract:** `design/settings-agents/consumer-contract.md` names real exports (`ProjectSetupSummarySchema`, `projectsRefs.setup`, `createStream`, `stream_failed` / `unknown_stream`).

The fix does not build a transactional upgrade (owned by LZ-304) and adds no gates.

## Checks

| Command                                                           | Result                                                                                                      |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `bun run verify`                                                  | exit 0. An earlier variant failed `unbounded-reads` on a new `.all()`; it was replaced with temp-table SQL. |
| `git diff --check`                                                | clean                                                                                                       |
| `bun test --timeout 120000 src/projects/ test/projects-settings/` | 151 pass / 0 fail (21 files)                                                                                |
| `bun test --timeout 120000 src/streams/ src/core/`                | 186 pass / 0 fail                                                                                           |
| `bun run build:server`                                            | exit 0                                                                                                      |

## Uncovered

- The production projection owner and an actual in-process plugin reload were not exercised. The test calls the registered backfill page directly after the reinstall.
- An older bundle (generation 1) still running against a database at generation 2 is refused by `installSchema` ("Unsupported … generation"). That behavior is existing, and coordinated upgrade belongs to LZ-304.

## Analyzer

The `lz-fallow-report` inspection runs `4b4ff1b6` (before, `d2d32238e`) and `da20aae3` (after,
`c2909f81a`) gave dead code 23 → 23, duplication 4 → 4 and health 4857 → 4858 findings.
`lz-fallow-audit` returned clean / pass with no findings introduced by this review. The analyzer
was not used as a gate.
