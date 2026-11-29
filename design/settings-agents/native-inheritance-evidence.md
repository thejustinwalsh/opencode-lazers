# Native instruction inheritance evidence

## Observed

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
