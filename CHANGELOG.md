# Changelog

## 0.3.1

### Added

- Delegate live product checks to Verifier with project-specific browser or device tools.

### Changed

- Manage schedules and their outputs in native OpenCode Automations.
- Ask OpenCode Automations to start a fresh LAZERS Architect session on each run.

### Fixed

- Stop a cancelled worker’s running shell jobs even if its turn has already ended. Wait for the jobs to exit before cleaning up its worktree.
- Preserve held adoption worktrees while a detached OpenCode shell is running or the service cannot report its activity.
- Refresh integration review receipts on the recorded landing branch and exclude receipts for other targets during cleanup.
- Show active candidate rechecks in Tasks and distinguish a dependency install timeout from a check failure.
- Use runtime check receipts during recovery and review, and run focused diagnostics when a new result guides the fix.
- Route dependency setup failures to Architect. Give the setup agent a guide for verification profiles and project prompt supplements.
- Inspect the running setup step and recent output through `lz-project-profile`. Stop cancels the command and cleans up its proof worktree.
- Discover declared Volta and mise executables during project setup. Probe tool versions with the same checkout and environment as the profile commands.
- Keep the renderer connected while Omni loads. Continue slow downloads and uploads while they make progress and show a retry control when loading fails.
- Configure the Fallow analysis budget per project, including runs that continue until completion or cancellation.
- Remove the two-minute dependency setup limit and support an optional per-project install budget.
- Edit project prompt supplements in Agents → Assignments. Settings opens without a project session selector.
- Refresh public benchmarks daily and on demand from Agents → Compare → Benchmark. Use the current Artificial Analysis Engineering Index on OpenRouter, and preserve saved scores when a refresh comes back empty.

## 0.3.0

### Added

- Changes comparisons with pinned source, symbol-backed sections, anchored discussions,
  and integration history. Structural diff, complexity, duplication and secret analysis
  run from shipped WebAssembly producers.
- Native Auditor integration review before Architect records a landing.
- Automatic transactional startup upgrades, with retained task, attempt, review, audit,
  comparison and settings history.
- Project setup, agent supplements and assignments, hierarchical delegated-agent
  capacity, and updated Settings, Tasks, Radar and Trajectory controls.
- Installed-package upgrade, rollback/retry and Fallow mutation smoke qualification.
- Sessionless Dashboard with live Radar, Tasks, Automata, Models, and navigation
  to existing detail views.
- Isolated native-checkout descendant qualification that preserves retained
  worker attempts and drafts in the shared checkout.
- `/lz-setup` opens the current project's setup Architect from the Desktop composer.

### Fixed

- Install isolated-adoption storage when upgrading an existing runner-generation-23
  database, preserving retained records and legacy qualification fingerprints.
- Show authoritative worker and takeover activity in Trajectory while preserving
  hold and attention states; reject stale task, attempt and owner observations.
- Release retired native-event context references and deliver cadence reviews
  to the current Architect without cancelling unrelated queued input.
- Keep startup and toolchain qualification fixtures isolated, with real diagnostic
  controls and environment-correct executable discovery.

- Keep pinned Changes comparisons stable while reading and preserve comment
  pagination as new replies arrive.
- Show new integrations in open Changes views and retain the selected comparison.

See [the 0.3.0 release notes](docs/releases/0.3.0.md) for install and upgrade details.

## 0.2.1 - 2026-11-28

### Fixed

- Release idle worker capacity and reacquire it before the same worker resumes.
- Share delegated-agent capacity across canonical project and worktree identities.
- Revisit blocked plans and accepted work when an earlier Architect notification remains unresolved.
- Avoid write transactions during read-only idle queue checks.
- Release memory retained by completed Fallow WebAssembly analyses.
- Reconnect local inference after idle provider release without replacing an active model owner.
- Read historical task panels after their worker worktrees are removed.
- Clean up settled superseded verification work while preserving dirty and unmerged changes.

Review is in development for 0.3.0 and is not included in this patch.
