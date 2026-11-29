# Native instruction inheritance evidence

## Earlier embedded experiment

- The embedded `@opencode/sdk` package used by this checkout is `2.3.0`
  (`node_modules/@opencode/sdk/package.json`). The system CLI reports
  `opencode v2.4.1`; it was not used as the test host.
- An embedded SDK experiment using `@opencode/sdk/effect` and Effect plugins loaded the fixture
  agent registry after the first prompt. A registered `lz.projects.agentInstructions` read returned
  the project key, packaged base, native worker system sentinel, and
  `nativeProvenance.kind: "agent-registry"`. This confirms that the native system is read from the
  effective agent registry, not from an exposed config file path.
- The experiment configured embedded app metadata from the pinned SDK package version so LAZERS
  could evaluate its host-version gate. That configured metadata is not independent evidence of the
  native binary version.

## Takeover verification

The existing attempt was taken over through `lz-request-handoff`; its worker
reported quiescence and preserved the feature at `956abba60`. The checkout was
clean. No replacement implementation worker was created.

An independent runner subsequently observed:

| Command                                                                                                                                                                        | Exit | Result                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---: | ---------------------------------------------------- |
| `bun run verify`                                                                                                                                                               |    0 | Formatting and lint autofixes ran; typecheck passed. |
| `git diff --check`                                                                                                                                                             |    0 | Clean.                                               |
| `bun test --timeout 120000 src/agents/ src/architect.test.ts src/runner/roles.test.ts src/projects/agent-instructions/ src/projects/settings.test.ts src/projects/rpc.test.ts` |    0 | 40 passed, 0 failed; 262 assertions across 7 files.  |
| `bun run build:server`                                                                                                                                                         |    0 | Built successfully.                                  |

These checks establish source-level behavior, not real native-worker inheritance.
The regular service's public `/api/info` currently reports OpenCode **2.4.2**.
The native acceptance probe will use the smallest ordinary real-product path
with owned project settings; a large embedded fake-provider fixture is not a
product requirement. Root owns the main checkout's SDK-pin alignment and service
activation. The worker checkout's dependency changes remain preserved separately.

The unused embedded adapter and its core binding were subsequently removed from
the deliverable; the complete prototype remains recoverable in `956abba60`.
Ordinary production service discovery is unchanged. No dependency manifest or
lockfile was edited during this simplification; Root owns their integration.

After simplification, verification and the server build passed. The expanded
focused run reported **46 passed, 1 failed, 291 assertions**: the unchanged
`src/core/reload.test.ts` lease-handoff test failed with
`no such table: delegated_agent_admissions`. This checkout predates the landed
pre-core upgrade composition. Merge the reviewed main baseline and rerun the
affected checks; this failure is not waived or a passed native probe.

The takeover checkout then merged reviewed main in `a0480de45`, preserving the
feature and prototype-removal commits without rewriting history or touching
Root's active files. The same expanded command subsequently passed:
**47 passed, 0 failed, 295 assertions across 9 files**. `bun run verify`,
`bun run build:server` and `git diff --check` each exited 0. This closes that
composition failure, not the native acceptance gap.

### Real-product probe procedure

1. Root activates the reviewed candidate on the regular 2.4.2 service. Do not
   assume a fixture-local package overrides an already-global plugin with the
   same ID.
2. Create independent owned repositories A and B with distinct root commits,
   no shared remote, and committed `AGENTS.md` markers. Use fixture-only native
   agent markers and a read-only public-hook observer discoverable from their
   native worktrees. Preserve real provider configuration and credentials.
3. Use registered Projects RPC to save A's implementor supplement by canonical
   project key and expected revision. Do not modify real-user project settings.
4. Each fixture Architect submits one tiny task and isolated plan through the
   ordinary LAZERS tools. Observe actual managed native worker/session/worktree
   identity and outgoing instruction-marker counts: once in A, absent in B.
5. At Root's coordinated quiet reload boundary, verify the same stable entry
   remains singular. Exercise unchanged save, update and clear through CAS RPC.
   Prompt admission with `resume:false`, followed by cancellation of that probe
   inbox item, refreshes instructions without replaying implementation work.
   Small real-provider `session.generate` calls can establish subsequent model
   consumption; entry inventory alone cannot.
6. Retain only sanitized marker counts, exact execution routes, native identities
   and command results. Restore owned settings, cancel probe inbox items, close
   streams and use ordinary non-forced cleanup. Do not touch the original
   implementation session.

## Not established

The runtime-managed worker prompt, worktree inheritance, reload deduplication, update, and clear
were **not** observed. The embedded SDK test did not dispatch a worker. Its focused run failed after
the worker-prompt timeout because the runtime's `nativeHost` could not discover a same-process
native outcome inbox.

The boundary is concrete: `src/runner/native.ts` calls
`Service.discover({ version: ctx.app.version })` and rejects the runtime if no service endpoint is
registered. OpenCode 2.3.0's embedded `OpenCode.create` exposes its client but does not expose the
embedded host's `fetch` or register that host as a local native service. The test's attempt to route
the service client through the SDK failed because `app.fetch` is not part of the public embedded
SDK interface.

The attempted command was:

```sh
bun test --timeout 120000 test/agents/native-inheritance.test.ts
```

The test file was removed rather than retaining a known-failing or partial integration test. The
remaining source, Projects RPC, and composition tests do not prove runtime-managed native worker
inheritance. A follow-up must host the fixture through a native OpenCode service that registers its
actual endpoint, then verify the worker request and its update/clear behavior. Do not treat the
configured embedded app metadata or this partial registry read as native worker acceptance.
