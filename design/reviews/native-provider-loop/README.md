# Native provider-loop regressions

**Task:** LZ-323 · **Observed:** 2026-11-30

## Boundary

The tests pin the public OpenCode 2.4.2 surfaces: `@opencode/sdk/effect` for the
embedded native session smoke test, `@opencode/server/fetch`'s public
`ServerFetch.make` for real server routes without a listening socket, and
`@opencode/client/promise` plus `@opencode/client/service` for native session,
message, worktree, and discovery operations. The real LAZERS plugin is registered
from `src/index.ts` through a local plugin entrypoint.

The test-only provider registers through the public Effect plugin
`ctx.aisdk.hook("sdk")` and `ctx.aisdk.hook("language")` extension points. Its
`LanguageModelV3` comes from `@ai-sdk/provider@3.0.8`; scripted model results pass
through OpenCode's real session execution, tools, messages, and LAZERS scheduler.
`@opencode/sdk`, `@opencode/server`, `@opencode/client`, `@opencode/plugin`,
`@opencode/schema`, and `@opencode/ai` are pinned to `2.4.2`.

Each normal test runs in an owned child process with isolated `HOME`, XDG
directories, OpenCode and LAZERS databases, config, and a private Git clone.
`ServerFetch` handles only the fixture's `.invalid` URL; its fetch and any other
origin throw. The discovery record uses the actual test-process PID, which is
cross-checked against `server.info()` and version `2.4.2`. No credentials,
inference, external network, regular service, or Desktop is used. Teardown waits
for observed native sessions, removes only clean fixture worktrees through
`client.worktree.remove({ force: false })`, closes the Effect scope, and deletes
the fixture. If cleanup cannot be proved, it retains the fixture and reports its
path and reason.

## Coverage

- **Tool roundtrip:** A real registered write tool executes in the session's
  workspace. Assertions compare the native tool call/message IDs, the actual
  tool result in the next provider prompt, the filesystem content, and the
  artifact and attempt-bound ordinary verification receipt.
- **Retry and failure:** A retryable provider failure is followed by the same
  session's request and successful tool execution; prompt, route, request count,
  retry event, and single filesystem side effect are checked. A separate
  non-retryable failure remains failed while an independent admitted plan
  dispatches and completes.
- **Restart and binding:** One worker writes a receipt, then blocks in an actual
  provider request which is interrupted. The scoped host is closed and reopened
  against the same database. Native startup recovery continues on the original
  session and attempt, ordinary verification completes, and a second worker
  remains bound to a distinct session and attempt. The test checks no tool
  replay, cross-session effects, or premature acceptance.
- **Negative probe:** The scripted transport can suppress the tool result in
  the subsequent provider prompt. The scheduler assertion then fails at
  the tool-result assertion in `native-scheduler.scenario.ts`.

## Commands and observed results

- **Pass**

  ```sh
  bun run verify && git diff --check
  ```

  Formatter, lint auto-fix, repository read checks, and typecheck completed;
  `git diff --check` was clean. Repository lint emitted existing warnings
  outside this change.

- **Pass, run 1:** 5 tests, 15 assertions; 41.01 s.

  ```sh
  bun test --timeout 120000 ./test/native-provider-loop/
  ```

- **Pass, run 2 immediately after run 1:** 5 tests, 15 assertions; 38.42 s.

  ```sh
  bun test --timeout 120000 ./test/native-provider-loop/
  ```

- **Pass:** 107 tests, 887 assertions across 8 files; 37.30 s.

  ```sh
  bun test --timeout 120000 src/runner/plan-work.test.ts src/runner/plan-work-runtime.test.ts src/runner/plan-work-races.test.ts src/runner/plan-cleanup-races.test.ts src/runner/plan-shared-sources.test.ts src/runner/native.test.ts src/runner/integration-review/
  ```

- **Expected failure:** 0 tests passed, 1 failed, 25 assertions. The real
  next-request prompt lacks
  `receipt written: written by the scheduled native worker`.

  ```sh
  LAZERS_NATIVE_NEGATIVE_PROBE=tool-result bun test --timeout 120000 ./test/native-provider-loop/native-scheduler.scenario.ts
  ```

- **Warn:** `lz-fallow-audit` over `package.json`, `bun.lock`,
  `test/native-provider-loop`, and `design/reviews/native-provider-loop`
  reported 0 errors and 16 test-only complexity warnings, with no unused-file
  or unused-export findings.

During development, a full-suite run first exposed that OpenCode's native
worktree list includes the canonical project root; the cleanup guard now ignores
that root and removes only clean child worktrees through the API. A later run
passed, but the immediately following run failed when a delayed LAZERS decision
prewarm touched the fixture database after the child had removed it. The
successful cleanup now records the private fixture for its owned parent process
to remove after the child exits. After that fix, the final two consecutive
full-suite runs above pass. Four temporary fixtures from the first cleanup-guard
failure were confirmed to have no live host PID or registered child Git
worktrees, then removed.

## Limits

These regressions establish deterministic native host/provider/session/tool and
LAZERS runtime behavior for the covered cases. They do not measure real-model
quality, qualify OpenCode Desktop, or cover every native scheduling,
interruption, provider, and restart interleaving. The `ServerFetch` host is an
in-process public HTTP handler, not a listening service process.
