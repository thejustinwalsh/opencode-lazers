# Isolated-candidate adoption evidence

## Behavior covered

- A clean registered same-repository worktree is bound by canonical directory,
  branch, commit, tree, and index tree. Foreign, unregistered, dirty, or mutated
  candidates are rejected, including mutations during a held task check.
- Fresh task and combined checks use owned worktrees. The caller candidate, dirty
  plan home, worker attempt, and worker session remain unchanged. Cancellation
  settles and removes owned check worktrees without removing the caller candidate.
- Prepared and receipt-written recovery reuse the persisted candidate binding.
  Managed review receives the exact candidate identity; legacy home-based
  adoption and v1 fingerprints remain covered by the existing adoption suite.

## Checks

- `/Users/tjw/.bun/bin/bun test --timeout 120000 ./src/runner/adopted-descendant.test.ts ./test/adoption-isolated-candidate/`
  — passed, 48 tests.
- `/Users/tjw/.bun/bin/bun test --timeout 120000 ./src/runner/schema.test.ts`
  — passed, 15 tests.
- `/Users/tjw/.bun/bin/bun check`
  — passed, 2,041 files.
- `/Users/tjw/.bun/bin/bun lint src/runner/adopted-descendant.test.ts src/runner/adoption-execution.ts src/runner/adoption-preparation.ts src/runner/adoption/candidate.ts src/runner/commands-retained.ts src/runner/integration-review/contract.ts src/runner/integration/adopted-source.ts src/runner/runtime-helpers.ts src/runner/schema.test.ts src/runner/schema.ts src/runner/store.ts src/runner/tools.ts test/adoption-isolated-candidate/candidate.test.ts test/adoption-isolated-candidate/lifecycle.test.ts test/adoption-isolated-candidate/lifecycle-support.ts test/adoption-isolated-candidate/runner-fixture.ts`
  — passed, 16 files.
- `git diff --check`
  — passed.
- `/Users/tjw/.bun/bin/bun test --timeout 120000 ./test/integration-review/ ./src/runner/transition-reads.test.ts ./src/runner/retained-reverify.test.ts`
  — run twice; both runs had 55 passes and 1 failure. The existing retained-reverify
  cancellation test expected plan state `cancelled` but observed `cancelling`.
- `/Users/tjw/.bun/bin/bun test --timeout 120000 ./src/runner/retained-reverify.test.ts --test-name-pattern "cancel and database reopen cannot accept a late retained-check result"`
  — reproduced the same retained-reverify cancellation-state failure in isolation.

The shell `PATH` omitted Bun, so checks used the installed executable at
`/Users/tjw/.bun/bin/bun`.
