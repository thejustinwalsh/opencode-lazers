# Native lifetime settlement — 2026-11-29

Task LZ-310. Three baseline failures, two causes. Neither is the shared "post-close store read"
the readiness review guessed for all three.

This records the original worker investigation. The [integration review](integration-round-1.md)
adds a real empty-page retirement defect and the composed shutdown/admission correction.

## Baseline (untouched `6340342c0`)

`bun test --timeout 120000 src/core/host-messages.test.ts src/progress/native.test.ts
src/progress/reconstruction.test.ts src/runner/runtime-start-routes.test.ts src/core/reload.test.ts`:
75 pass, 3 fail.

| Test                                                             | Failing assertion                                        |
| ---------------------------------------------------------------- | -------------------------------------------------------- |
| `native.test.ts` replacement recovery … suspended `get` read     | `fixture.store.repository.connection` is not `undefined` |
| `native.test.ts` replacement recovery … suspended `context` read | same                                                     |
| `runtime-start-routes.test.ts` disposed follower Start           | `followerRepository.connection` is not `undefined`       |

## Cause 1: the probe reopened the repository

`TaskRepository` reopens lazily. Since `1ac5ab764` (`feat(storage): upgrade required schemas
transactionally`) `connection` is a private getter:

```ts
private get connection(): SharedConnection {
  return this.shared ?? this.open() // reading it on a closed repository reopens it
}
```

The tests probed `(repository as { connection?: unknown }).connection`. The probe itself
acquired a new process-wide handle. A stack captured at the reopen pointed at the test line,
not product code. Earlier, the field had been renamed `connection` → `shared`, so the same
probe had been vacuous (always `undefined`) until the getter arrived.

Fix: probe `repository.isClosed` (`this.shared === undefined`, no side effect). The assertion
is not weaker. With the probe fixed, reordering `assignmentIsCurrent()` in
`src/progress/native.ts` so the retired continuation reads the store before `isCurrent()` fails
both `get` and `context` cases (`Expected: true, Received: false`). The unmodified production
code passes: the retired reconstruction is fenced by `isCurrent()`, and cursor, tool-count,
late-result and replacement-capture assertions are unchanged.

## Cause 2: a disposed runtime's Start outlived `stop()`

With the probe fixed, the disposed-follower test still failed: `isClosed` was `false`. The
captured reopen stack:

```text
installFallowConfigSchema ← getLatestFallowConfig ← hasFallowConfig
  ← fallowConfigGate ← TaskRuntime.startTask (runtime.ts, after `await workerModel`)
```

Production shutdown (`src/core/core.ts` `disposeCore`) runs registration dispose →
`runtime.stop()` → `repository.close()`. `startTask` and `submitPlan` read and write the store
between host awaits, and `stop()` waited only for a running tick. A Start suspended on a host
read when shutdown began resumed against the closed repository and reopened a shared handle
that no owner releases (a connection leak plus writes after close).

Fix: `RuntimeOperations` (`src/runner/runtime-operations.ts`) tracks admitted promises.
`startTask`/`submitPlan` run through it; the runtime's existing stopped flag refuses new ones
(`Task runtime is stopped`) synchronously when shutdown starts. `stop()` drains admitted
operations before it resolves, so the caller's `repository.close()` is final. The composed
Start keeps main's post-await stop guards: a suspended Start stops before creating a plan,
while a plan already submitted before retirement remains available to the elected owner.
That owner starts it exactly once, as the disposed-follower regression asserts.

```text
Start ──await host──▶ stop guard ✗ disposed──▶ settles
          ▲ stop() begins          stop() drains ────▶ resolves ─▶ close()
```

## Checks

| Check                                                 | Before                  | After        |
| ----------------------------------------------------- | ----------------------- | ------------ |
| Regression command (5 files)                          | 75 pass / 3 fail        | 78 pass / 0  |
| `runtime-start-routes.test.ts` ×3                     | disposed follower fails | 21/21 each   |
| `test/native-lifetime/`                               | —                       | 4 pass       |
| Remove `await this.operations.close()`                | —                       | 2 tests fail |
| Retired continuation reads store before `isCurrent()` | —                       | 2 tests fail |

`test/native-lifetime/` holds the retained regressions:

- `runtime-stop-start.test.ts`: a production `TaskRuntime` Start suspended on a host read keeps
  `stop()` pending until it settles; closing afterwards leaves `isClosed` true. A stopped
  runtime refuses Start and submission without touching its closed store.
- `retired-read.test.ts`: `isClosed` probes are side-effect free and detect late use; a
  reconstruction participant retired during a suspended read sees `isCurrent() === false`, its
  closed store stays closed, the replacement recovers the session once, and the retired read
  leaves the diagnostics.

- Broad runner run (24 `runtime*.test.ts` + `core.test.ts`): 520 pass, 1 fail. The failure,
  `runtime-combined.test.ts` "reviewed combined merge removes only owned Git worktrees", fails
  identically with the baseline `runtime.ts`; it is the recorded combined-cleanup baseline owned
  by the retained verification recovery outcome.

## Remaining limits

- `stop()` now waits on admitted Start/submission host awaits, as it already waited on a running
  tick. A host read that never settles holds shutdown the same way.
- Other runtime entry points that await and then touch the store (commands, cancel/retry) were
  not changed; no failing case was reproduced for them. They can join `RuntimeOperations` if one is.
- `TaskRepository`'s lazy reopen is unchanged. It is a deliberate compatibility contract; late
  users are fenced by their owners (`registerProject` checks `isClosed`, reconstruction checks
  `isCurrent()`, the runtime awaits its operations).
