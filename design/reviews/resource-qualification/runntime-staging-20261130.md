# LZ-314: ruNNtime adapter resource corrections

This records the initial adapter candidate and its original failures.
[The dependency continuation](dependency-staging-20261130.md) supersedes its
scope/pin/remaining-correction statements: the authorized upstream assembler and
binder correction is now retained, pinned and exercised in a fresh release consumer.

## Boundary and result

This candidate repairs demonstrated **adapter-owned** fan-out, copying, cache-key
and read-retirement defects. It does **not** establish a bounded total CPU-to-GPU
staging allocation or close Desktop/service memory attribution.

The narrowed task permits the adapter, lifecycle/runtime files, diagnostics, and
this qualification directory. No dependency, contribution, external checkout,
host, setting, live bundle or window was changed. Assembled native/panel
qualification remains with LZ-322, per
[the authoritative scope](../../../.agents/plans/thread-outcomes-20261129.md#memory-and-cpu-qualification).

Inspected installed package: ruNNtime `0.2.0`, release `lazers-omni-625c05e`,
revision `625c05e0834753302aef41a122e7121f6c6e3276`. Model routes and artifacts
are unchanged: LFM3 GGUF revision `3d29af2ad166f8299c2d820937e47dc0add20ffc`,
D1 Q8 revision `02b55d7076f15129e59ab3f94783f32c4b088674`, tokenizer revisions
from `src/webgpu/manifest.ts`. The new reader measurement uses a **synthetic
32 MiB F32 safetensors table**, not either full model and not GPU inference.
Bun reports `1.4.4-canary.1 (da867c60b)`, macOS arm64.

## Source findings and chosen repair

| Finding                                                                                                                                                        | Common cause                                                       | Repair / remaining tradeoff                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cachedModelRangeSource()` gave every concurrent range four IPC prefetch slots. The installed `chunkedSource()` requests all tensor chunks with `Promise.all`. | A per-range budget was mistaken for a per-source budget.           | Share four IPC slots across ranges of one source. Cancelled waiters leave the queue; errors release their slot. Completed tensor chunks are still retained by the dependency.                                                                                                         |
| `PinnedTokenizerCache.getOrCompute()` cloned every uncached weight range with `ArrayBuffer.slice()`.                                                           | The non-caching path implemented cache isolation it did not need.  | Return an already-owned, exact-size `ArrayBuffer` directly. Copy partial/shared backing stores to preserve range isolation. Retain no weight entry.                                                                                                                                   |
| Its tokenizer predicate expected `json/lazers/lfm3-tokenizer/...`; the installed loader uses `json/lfm3-base-v1/<tokenizer URL without scheme>`.               | Weight `cacheId` and JSON cache identity are different contracts.  | Match the exact pinned JSON key. Keep one tokenizer entry and copy returned tokenizer bytes so callers cannot corrupt it. Requalify this key on dependency upgrades.                                                                                                                  |
| Omni projector reads used the caller signal; D1 had no model-owned range cancellation.                                                                         | Not every file read belonged to the existing engine/root lifetime. | Both factories use the same range-lifetime helper. Failure and disposal abort all their sources, including queued reads. Successful loading detaches the caller listener so its later timeout cannot kill lazy GGUF inference reads. Engine/root disposal ordering remains unchanged. |

These changes extend the existing adapter/owner. They introduce no inference
backend, polling loop, model eviction policy, XState workflow or ownership route.
The tokenizer cache is deliberately retained across model swaps; it is fixed
non-weight data, not a checkpoint cache.

## Discriminating checks and observed quantities

`test/resource-qualification/ranges.test.ts` imports the **installed** safetensors
reader from its bundled shared module. That private import is confined to the
probe; production still imports only `runntime/zoo`. It fails explicitly if the
bundle layout changes. The test checks decoded table bytes/values as well as the
concurrency ceiling.

The two `.probe.ts` programs run through the existing owned-process harness.
Their factory/device fault injection tests the production adapter's passed
cache, sources and disposal wiring, **not** real GPU upload or model output.
Mocks cannot contaminate the normal project suites.

| Quantity / scenario                                                   |             Before correction |                                        After correction |
| --------------------------------------------------------------------- | ----------------------------: | ------------------------------------------------------: |
| Peak active IPC calls for installed reader + 32 MiB synthetic table   |                            17 |                                                       4 |
| Peak sum of active requested body bytes, same corrected fixture       |                  Not recorded |                                               8,388,608 |
| Extra copy of one exact-size 8 MiB uncached weight range              |        Distinct cloned buffer |                            Same backing buffer; no copy |
| Tokenizer computations over two loads, same pinned key                |                             2 |                                                       1 |
| Reads started before cancellation of 16 requested small ranges        |                            16 |                                                       4 |
| Omni model + projector signals aborted at unload / factory failure    |            Projector survived |                                            Both aborted |
| D1 signals aborted at factory failure with caller still live          |                      Survived | All four active reads aborted; queued reads never start |
| D1 unload with 16 pending ranges                                      |     Not separately run before |                               Four started; all retired |
| GPU-root destruction in each corrected fault-injected retirement case | Not separately counted before |                                                       1 |

The four-slot budget is **per source**. Each IPC request is at most 2 MiB:
8 MiB of requested body bytes per source, or at most 16 MiB across Omni's two
sources if they overlap. Base64 strings, decoded chunks, completed range results,
tensor transforms and driver allocations are **not included** in that bound.
Do not label it total staging memory, RSS or a physical-GPU measurement.

The cancellation test also checks removal of wait listeners. A refused cache
read releases its slot while another range completes. The retirement probe
checks removal of the caller listener, rejects late work, and proves that
aborting the completed Omni load request does not prematurely retire its lazy
model/projector sources.

## Remaining dependency boundary

The installed source, `node_modules/runntime/dist/classifier-DCLEmcee.mjs`, maps
these regions to their original source names:

- `src/core/weights/safetensors.ts: chunkedSource()` (bundled lines 63797–63833)
  retains all chunks of a requested tensor in `parts = await Promise.all(...)`,
  then allocates the assembled output. Its four-entry chunk cache does not bound
  `parts`. The adapter IPC limiter cannot release those completed results.
- `src/core/nn/loadStateDict.ts: bindStateDict()` (64168–64214) binds tensors
  serially, but materializes/preprocesses whole tensors. Its synchronous upload
  callback calls `queue.writeBuffer`; there is no awaited per-upload completion
  fence in the loop.
- `src/core/weights/gguf.ts: ggufTensor()` (66100–66109) can clone/convert full
  float tensor ranges. Packed/derived transformations have their own arrays.
- The public zoo `LoadOptions` has no upload-budget/chunk-binding hook.
  `openWeights()` forwards cache options but not a streaming upload strategy.

Therefore **remaining full-model peak/steady CPU buffers, driver upload staging,
GPU allocation/release and load/cancel/swap physical-memory series are
unmeasured in this candidate**. Four IPCs alone cannot prove them bounded.
The smallest next correction belongs in ruNNtime's existing weight binder and
range assembler: consume/copy bounded chunks without retaining every chunk,
and fence or budget uploads before materializing the next tensor. Preserve
transform semantics and required CPU parameters. It requires an authorized
contribution/pin change (or explicitly bounded external checkout); none is
authorized by this narrowed scope. This gap was reported to Architect.

D1's 268,435,456-byte CPU embedding table is required inference data, not a
duplicate full GPU embedding. No deletion or model change is proposed. Prior
regular-Desktop measurements and their limits remain in
[the renderer review](../renderer-memory-20261129.md#d1-residency-and-prior-crash)
and [the matched earlier memory series](../runntime-desktop-memory-20261115.md).
No new service/Fallow reload series, session reopen, stream reconnect,
renderer replacement/source-retention, idle/active CPU or M6
invalidation/query/render series was performed. Existing host contributions
remain uninstalled; unknown service/host attribution is not leak closure.

## Executed checks

No home configuration, SDK installation, exported environment variable, server,
downloaded model or external checkout setup was needed. Existing `node_modules`
and the workspace toolchain were used.

| Exact command                                                                                                                                              | Result                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `bun test --timeout 120000 ./test/resource-qualification/` — initial fixture                                                                               | 0 pass, 3 fail. One failure was a fixture `Buffer.copy` offset error, fixed before comparing production behavior. |
| `bun test --timeout 120000 ./test/resource-qualification/` — corrected fixture, unchanged production                                                       | 0 pass, 4 fail: weight clone, tokenizer miss, 17 IPCs, 16 reads before cancellation.                              |
| `bun test --timeout 120000 ./test/resource-qualification/ src/webgpu/runntime-adapter.test.ts src/webgpu/files-fetch.test.ts`                              | 9 pass, 0 fail after the cache/concurrency correction.                                                            |
| `bun test --timeout 120000 ./test/resource-qualification/cache.test.ts` — new retirement probes before lifetime correction                                 | 2 pass, 3 fail: Omni unload, Omni factory failure, D1 factory failure.                                            |
| `bun test --timeout 120000 ./test/resource-qualification/ src/webgpu/runntime-adapter.test.ts src/webgpu/files-fetch.test.ts src/webgpu/lifecycle.test.ts` | 15 pass, 0 fail after lifetime correction.                                                                        |
| `bun fmt src/webgpu/runntime-adapter.ts test/resource-qualification && bun lint --fix src/webgpu/runntime-adapter.ts test/resource-qualification`          | Pass; four files formatted, no lint problems in five files.                                                       |
| `bun check`                                                                                                                                                | Pass; no type errors in 1,950 files.                                                                              |
| `bun test --timeout 120000 ./test/resource-qualification/ src/webgpu/` — final tests, including additional unload/error cases                              | 196 pass, 0 fail; 1,157 assertions, 39 files.                                                                     |
| `bun test --timeout 120000 ./test/resource-qualification/cache.test.ts` — after adding explicit rejection of late retired-source reads                     | 6 pass, 0 fail; 26 parent-test assertions plus child probe assertions.                                            |

Runtime-owned acceptance commands and the follow-up Fallow audit have not yet
run at authoring. Baseline audit `9af1a4fa-39e0-488d-8c85-ab5dcabfde1c`
was completed and read. Its adapter `read()` CRAP/complexity and hotspot entries
are inherited context; this change adds coverage without suppressing them.

`bun fmt test/resource-qualification/retirement.probe.ts design/reviews/resource-qualification/runntime-staging-20261130.md && git diff --check`
also passed: the report was formatted and the diff has no whitespace errors.

### Verification repair

Runtime `bun run verify && git diff --check` failed with TS18048 at
`retirement.probe.ts:90`: the CLI scenario could be undefined. Its lint stage
reported 123 warnings and no errors. The probe now asserts that its required
scenario argument exists before installing mocks or allocating resources;
TypeScript narrows the value without a non-null assertion.

After this repair:

- `bun check`: pass, no type errors in 1,950 files.
- `bun test --timeout 120000 ./test/resource-qualification/`: 9 pass, 0 fail,
  38 parent-test assertions plus child probe assertions. The installed reader
  again measured four active reads and 8,388,608 active requested bytes.

The full acceptance pipeline remains runtime-owned; these focused results do
not replace its failed receipt or claim an acceptance rerun.
