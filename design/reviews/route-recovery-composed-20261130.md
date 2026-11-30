# Composed route recovery: verification and activation handoff

This is the current handoff. The earlier unmerged-305 restriction is superseded.
The earlier reports and red receipts remain historical evidence, not current
instructions or a claim that this composition is blocked.

## Candidate and changes

Architect supplied the native checkout
`/Users/tjw/Documents/ChatGPT/opencode-lazers.worktrees/integration-route-recovery-sol`
at `cf01b7287b47e295d64243f766b6a2ed6948eb72`. It already combines current main
`7b7a0a80` with the recovery lane and the existing 305 F1/F2 fixes, cherry-picked
as `f90cdc1f4` and `cf01b7287`. This worker did not synchronize or move that base.

Signed source commit: `fc6bed28` (`fix(runner): recover routes of runtime-released reservations`).

| File                                       | Change                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/runner/plan-model-change.ts`          | Applied the bounded compatibility patch. The guard uses the existing `planWorkNodes` cancellation-epoch classification instead of rejecting every raw cancelled reservation. No second classifier or stored state was added.                                                                                                                                                               |
| `src/runner/model-change-released.test.ts` | Promoted the released-reservation diagnostic to permanent runtime-wired tests. Authorized recovery switches the same retained session, leaves policy/repair/cancellation history intact, sends no prompt until explicit resume, and resumes that same attempt on the new route. Explicit task cancellation still refuses a route change without a native switch or effect intent.          |
| `src/core/core.test.ts`                    | Repaired a demonstrated test assumption exposed by current core construction: measure the preferred-provider release's failover delta, not an absolute counter that can already include initial-provider-to-root selection. Register the test's handles for unconditional cleanup, preventing assertion failures from leaking cores into later tests. No core production behavior changed. |

The third file is necessary for the requested current-core regression check.
No managed 305/Changes review fixture, SSH identity, event label, or retained
owner's product source was changed.

## Check receipts

All commands below ran in this supplied composition. Environment: existing
installed dependencies, pinned OpenCode 2.4.2 and Bun
`1.4.4-canary.1 (da867c60b)`. No package/lockfile, home configuration or exported
environment was changed. The existing native model-switch fixture isolates its
own HOME/XDG directories and scripted provider; no live inference or listener is
started. No native harness was recreated.

### Exact original broad command

```sh
bun test --timeout 120000 src/runner/model-change.test.ts src/runner/runtime-start-routes.test.ts src/runner/retained-repair.test.ts src/runner/retained-repair-recovery/failed-check-resume.test.ts src/runner/failed-resume.test.ts src/runner/integration-review/runtime.test.ts src/runner/native.test.ts src/runner/interrupted-continuation.test.ts src/runner/attempt-settlement-observation.test.ts src/runner/plan-commands.test.ts src/runner/lifecycle-machines.test.ts src/runner/lifecycle-dead-ends.test.ts test/runner-model-change/native.test.ts
```

**223 pass, 0 fail**, 2,942 assertions, exit 0, **109.14 s**.
The three original retained-repair failures pass without changing their
assertions, filtering tests or substituting a diagnostic variant. This command
includes the pinned native provider/effort switch, failed-ack readback, busy and
foreign-session rejection, retained continuation and managed-review regressions.

### Permanent released-reservation and cancellation tests

```sh
bun test --timeout 120000 src/runner/model-change-released.test.ts src/runner/plan-work-release.test.ts
```

**4 pass, 0 fail**, 80 assertions, exit 0, **3.76 s**.

### Current native-input/core regressions

```sh
bun test --timeout 120000 src/runner/native-input.test.ts src/core/core.test.ts src/core/host-messages.test.ts
```

First run: **25 pass, 2 fail**, exit 1. The release test expected a total
failover count of 1 but observed 2. `createGambitHost` now reads `ctx.session`
during construction, observing the initial provider before the root provider
joins; `CapabilityHub.preferred` counts both actual preference changes. The
failed absolute assertion skipped the test's manual releases, causing leaked
background work and a subsequent disk-I/O failure.

After correcting that test assumption and its cleanup, the **same command**
passed: **27 pass, 0 fail**, 147 assertions, exit 0, **1.191 s**, without the
leaked-core warnings. No production lifetime guard was weakened.

```sh
bun fmt src/core/core.test.ts
bun lint --fix src/core/core.test.ts
```

Both passed before the affected check was rerun.

### Quality and commit checks

```sh
bun run verify
```

Both runs passed, including the final run after the core-test repair:
1,861 files typechecked; unbounded-read and GUI read-contract checks passed.
Existing repository lint warnings remain. The command performs formatter and
lint autofixes; their changes are committed.

`git diff --check` and `git verify-commit HEAD` passed for source commit
`fc6bed28`. Signing and author identity remain the checkout's configured
Justin Walsh identity; no overrides were used.

## Fallow after verification

Full follow-up: `13329af1-072c-4ac4-99c7-3ae737c97fbc`, completed in this
composition with all five analyses available. Prior baseline
`413ae55c-b119-404e-9872-7c57e4db7472` and prior follow-up
`7c53c59c-8845-4327-ad80-e0f095c1e185` remain recorded. The current full scan
includes other Architect-composed work, so its whole-repository differences are
not attributed solely to this repair.

The changed-path `lz-fallow-audit` of the three files above returned
**0 errors, 3 warnings**, against base `7b7a0a80`. These are the previously
reported static CRAP estimates in the plan amendment callback, confirmation
callback and assignment guard. The explicit fail-closed guards are covered by
runtime tests; they are retained without suppressions rather than split merely
to improve a static estimate. No new dead-code or duplication error was reported.

## Public signatures and safe activation

The pinned host already provides public
`ctx.session.switchModel({ sessionID, model: { providerID, id, variant? } })`.
No host upgrade or dependency installation is required.

The LAZERS tool schemas are in source: `src/runner/tools.ts` registers
`CommandInput` and `IntegrationReviewInput`. The new `change-model` action is
available to Architect **only when the compiled plugin generation containing
these schemas and handlers is active**. This worker has not established that
the regular service currently advertises those new signatures. Source edits,
passing tests and Git integration alone do not activate them.

After Architect reviews and integrates this candidate:

1. Obtain the required Root activation boundary. Do not build or reload during
   an in-flight tool call or pending native form/permission; do not dismiss forms
   to manufacture a quiet boundary.
2. Build the server bundle from the integrated configured plugin checkout with
   `bun run build:server`. OpenCode loads `dist/server.js`; writing that watched
   bundle can activate it immediately. This is why the build waits until review,
   integration and activation authorization are complete.
3. Confirm the regular service's effective Architect tool schemas advertise
   `change-model` with `expectedModel`, `model` and authorization `reason`.
   If the loaded registry remains old, use the supported explicit service/location
   reload at the approved quiet boundary. Public `location.reload()` is
   server-wide across loaded locations, not worktree-scoped, and cancels pending
   forms/permissions. Do not reload the Desktop window.
4. Inspect current plan/attempt/review bindings and native quiescence, then use
   the explicit controls documented in `route-recovery-20261130.md`. Resume
   workers and reviews separately through their existing controls. Preserve
   original IDs/workspaces/history, current Sol-high assignments and the credit
   pause. Reuse the exact request after an ambiguous switch result.

No Root edits/build/reload/push, live route change, worker/review resume, new
dispatch, form dismissal, replacement task or replacement review occurred here.
The old worktrees are preserved. This result verifies route recovery with the
existing 305 F1/F2 fixes; it does **not** accept all of 305 or its retained reviews.
