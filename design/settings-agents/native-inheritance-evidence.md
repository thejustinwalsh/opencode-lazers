# Native instruction inheritance evidence

## Current real-service observations

The composed candidate `46e37e7df` passed formatting/lint/type checks, the server build,
and 51 focused tests / 306 assertions against OpenCode 2.4.2. Its 32 server artifacts were
backed up and staged at the existing global plugin source without changing source, preferences,
or the Desktop window. One authorized public `location.reload()` kept service PID 35685.
The staged server SHA-256 was
`e22240f8634b3cff9a7275d4fddf01b6f145896bdfe25d23137c9ac2ca88b631`.

An owned independent Git project inherited exactly one active global LAZERS plugin and its
instruction RPCs, plus a read-only observer. Preflight observed its native system canary, configured
route and permissions, but no packaged wrapper. The probe stopped before creating sessions,
tasks, supplements, workers or model requests; the owned location was evicted after a zero-session
inventory. This is a failed composition probe, not native inheritance acceptance.

The cause is pinned upstream ordering: OpenCode 2.4.2 activates package plugins before
`ConfigAgentPlugin`, whose later transform replaces configured `agent.system`.
See [`internal.ts:315–318`](https://github.com/anomalyco/opencode/blob/fc31a485317970bcf6be7b431a9830aaef875731/packages/core/src/plugin/internal.ts#L315-L318)
and [`config/plugin/agent.ts:85–103`](https://github.com/anomalyco/opencode/blob/fc31a485317970bcf6be7b431a9830aaef875731/packages/core/src/config/plugin/agent.ts#L85-L103).
The correction ensures the packaged base at the mutable outgoing request boundary while retaining
native system parts unchanged. Its acceptance must be checked in actual model inputs, not inferred
from the agent registry alone.

Sanitized probe records remain under the owned temporary directory
`lz293-native.WK9oHR`, including `RESULT-ACTIVATED.md`. Actual managed-worker inheritance,
repeat/reload deduplication, update, clear and cross-project isolation remain unproved.

### Corrected request probe: invalidated by activation drift

Candidate `051cdb666` subsequently ran on the regular 2.4.2 service, initially with verified
server SHA-256 `0dd7d32b4081ec5cd675774edc965c266abf274e882d0d8bd398792a4929d3cd`.
Both owned projects passed single-plugin, registered-RPC, native-route and policy preflight.
A saved its supplement by CAS at revision 1; B remained unset at revision 0.

Actual fixture Architects submitted these ordinary isolated plans:

| Fixture | Existing task                          | Existing plan                          |
| ------- | -------------------------------------- | -------------------------------------- |
| A       | `d918ca8b-137e-405c-b914-dccd8d62312b` | `5ca24f1c-059b-4a43-93b7-6174a161e714` |
| B       | `71c8f57f-7337-43dd-a998-e77aa08c45db` | `9e57b1c2-71ac-4747-a053-d3b67d6c147a` |

Three runtime-created attempts produced 21 primary request observations on the exact
`openai/gpt-6-luna#max` route. Native and own-project AGENTS canaries appeared once; the other
project's AGENTS canary was absent. However, the active server artifact changed before every
worker's first request to main-only SHA-256
`e729d624aeed8eaf862e2369c1333495c0092d5a158a9f017334cb592596f27a`.
The supplement RPCs then returned `rpc.method_not_found`; the bundle lacked both the supplement
RPC and request-composition implementation. Missing packaged/supplement request captures therefore
cannot be attributed to the validated candidate or counted as its acceptance.

Verification inference stopped. Both fixture plans were cancelled through normal controls;
surviving owned sessions are idle with clear inboxes, forms and permissions. Two clean, unmerged
fixture worktrees remain preserved. A's CAS clear could not complete while its RPC was absent;
restore it through the registered RPC after feature-bearing activation, not a manual database edit.
`RESULT-051-DRIFT.md` in the same owned evidence directory records identities and sanitized captures.

Root will perform the separately user-requested Desktop reload before the next activation.
After Root confirms completion, Architect owns the existing plugin source through the next native
probe result; competing main-only builds, artifact replacements and reloads are excluded for that
window. Reuse the existing fixture tasks and useful work. Until then, do not restage or infer.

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
