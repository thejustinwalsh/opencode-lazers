# Bounded weight staging (LZ-314)

Exact base: `625c05e0834753302aef41a122e7121f6c6e3276`.
Retained signed source commit: `e3a5791666f7f87157d16efd0d42d5b216d94440`.
Only the existing safetensors/GGUF chunk assembler, state-dict binder and their
two corresponding unit test files change. No model, route, kernel, artifact,
CPU embedding policy, custom upload sink or public API changes.

## Repair

1. Copy one fetched chunk into the destination before fetching the next.
   The four-chunk LRU remains the only reader cache. A failed/cancelled read
   stops that range immediately, instead of starting every remaining chunk.
2. After binding each default-GPU parameter **and buffer**, await the device
   queue's `onSubmittedWorkDone()`. The next tensor is not materialized until
   the prior upload completes. Keep the allocation bound before waiting, so
   the model's existing failure/disposal owner can release it if the fence
   rejects. CPU parameters and synchronous custom sinks retain their contracts.

This bounds outstanding default upload work to one tensor, not a fixed number
of bytes independent of model/transform size. It does not introduce a staging
pool, execution loop, cancellation owner or backend.

## Reproduction

Use Node >=22 and the committed pnpm 11.10.0 lock. In an exact-base checkout,
apply the retained patch and run:

```sh
pnpm install --frozen-lockfile
pnpm --filter runntime exec vitest run --project unit test/core/nn/loadStateDict.test.ts test/core/nn/module.test.ts test/core/nn/layers.test.ts test/core/weights/safetensors.test.ts test/core/weights/gguf.test.ts test/core/weights/transforms.test.ts --reporter=verbose
pnpm --filter runntime typecheck
pnpm --filter runntime pack --pack-destination <LAZERS>/vendor/runntime
```

Keep the actual package version `0.2.0`; rename the archive to
`runntime-0.2.0-e3a5791.tgz`. No release publication is required.
From LAZERS:

```sh
bun install --ignore-scripts
bun scripts/verify-runntime-contribution.ts --stage bounded-staging --repository <source-checkout>
bun test --timeout 120000 ./test/resource-qualification/ scripts/verify-runntime-contribution.test.ts
bun test --timeout 120000 scripts/release-package.test.ts
```

The contribution verifier reconstructs the patch; it does not execute or certify
the retained check commands. `evidence/` contains actual runs, including the
five failing-before tests and all successful focused unit tests.
`toolchain.json` records the separate format/lint/type/build operations and their
warnings. The package test exercises the existing release staging, installs in
a fresh consumer, checks exports/assets, no-native-binary and Review invariants,
and executes the corrected installed reader/binder.

For A/B, `staging.probe.ts` accepts a zoo entry file URL as its only optional
argument. Copy an original installed `625c05e` package into a temporary folder
beside a `node_modules` symlink to the LAZERS dependencies, then pass that
package's `dist/zoo/index.mjs` URL. Do not mutate the package cache or sibling
source checkouts. The probe imports private bundle aliases only for testing;
dependency upgrades must requalify them.

## Evidence limits

See [the qualification](../../../design/reviews/resource-qualification/dependency-staging-20261130.md).
The synthetic queue counts submitted bytes; it is not a physical GPU, an
allocation emulator or an RSS estimate. CPU `extraMemorySize` samples and weak
references observe actual installed reader buffers but do not establish a
full-model/driver bound. No listening server, private host mutation, Desktop
reload, new profile or live plugin build was used.
