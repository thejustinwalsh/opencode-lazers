# LZ-314 continuation: completed chunks and upload completion

## Cause and correction

The adapter-only candidate did not close the dependency defect. Four active IPC
calls bound requested bodies, not completed tensor chunks or queued GPU uploads.
The retained `89fa39c74` and `c0a98cfe4` changes remain unchanged.

| Source finding at exact `625c05e`                                                                                                           | Repair at `e3a5791`                                                                                                                            | Tradeoff                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `safetensors.ts:268` starts every chunk with `Promise.all`, retaining every part until whole-tensor assembly. GGUF uses this assembler too. | Allocate the output once; await/copy each chunk before advancing. Keep the existing four-chunk LRU.                                            | Per-range fetching is serial; the adapter still prefetches up to four 2 MiB bodies within a chunk. Parallel transform inputs can each own a range.                    |
| `loadStateDict.ts` materializes the next tensor immediately after synchronous `queue.writeBuffer`.                                          | Bind the returned allocation, then await `queue.onSubmittedWorkDone()` after every default-GPU parameter and buffer.                           | One upload's tensor-sized working set remains until completion; queue round trips can affect load latency. Custom sinks remain synchronous and unchanged.             |
| A completion fence can fail after allocation.                                                                                               | Keep ownership on the existing bound model slot before waiting; do not allocate a separate staging owner.                                      | Existing factory/model failure cleanup remains responsible for disposal. Tests reject both a fence and a later source read, then verify all allocations are released. |
| A development-relative tarball cannot be resolved inside a consumer-installed plugin archive by this Bun.                                   | Extend the existing release stager: install the committed archive in staging, then bundle its installed code under its actual `0.2.0` version. | Raw `bun pm pack` of the development manifest is not the release workflow. TypeGPU must be an explicit runtime dependency for the bundled library's peer import.      |

The exact source patch, signed source commit, real portable archive, pin, lock,
manifest revision and contribution verifier are retained. No model artifacts,
CPU tables, settings, routes, sibling main or unrelated source worktrees changed.
The release test compares source and installed archive bytes and bundled code,
then executes the consumer's corrected binder. It cannot silently pass with an
uncorrected registry package.

## Discriminating tests

Before the upstream correction, the two focused files ran **136 pass, 5 fail**:
the assembler copied poisoned earlier chunks, fetched chunks after cancellation,
and all three default binder completion scenarios failed to wait for a fence.
After correction, the six owning binder/module/layer/assembler/GGUF/transform
files ran **355 pass, 0 fail**. Uploaded values, f16/BF16/quantized transforms,
shared transform inputs, required CPU data, custom sinks, buffer ordering,
failure cleanup and idempotent model disposal are covered.

The installed-package probe uses six 8 MiB F32 GPU slots and one required 8 MiB
CPU table, generated from a 56 MiB synthetic safetensors checkpoint without a
resident input checkpoint copy. It verifies every submitted value and every CPU
table value, then disposes the model twice and verifies CPU/GPU slot release.
The second load follows the first unload (a supported serial swap), and a third
load cancels on a source read after one completed tensor. This is not either
full production model and not GPU inference.

## Matched observed series

Bun `1.4.4-canary.1 (da867c60b)`, macOS arm64; actual installed original
`625c05e` bundle versus actual corrected `e3a5791` bundle. Same 1 MiB dependency
chunks, 8 MiB tensor size, fresh-process protocol, fixture and sampling sites. Raw observations
are in `contributions/runntime/bounded-staging/evidence/installed-before-final.json`
and `installed-after.json`. Initial exploratory observations remain separately
named; they did not sample assembly at upload and are not used for peak comparisons.

| Quantity                                                      |                  Before |                   After |
| ------------------------------------------------------------- | ----------------------: | ----------------------: |
| Observed simultaneously live source chunks, first load / swap |                   8 / 8 |                   3 / 3 |
| Peak submitted-but-uncompleted bytes, first load / swap       | 50,331,648 / 50,331,648 |   8,388,608 / 8,388,608 |
| Submitted-but-uncompleted bytes at successful return          |              50,331,648 |                       0 |
| Completion calls, first load / swap / cancelled load          |               0 / 0 / 0 |               6 / 6 / 1 |
| Logical GPU slot bytes at successful return (unchanged)       |              50,331,648 |              50,331,648 |
| Logical GPU slot bytes after each disposal                    |                       0 |                       0 |
| Sampled JSC extra-memory peak, first load / swap              | 29,509,823 / 29,609,103 | 24,320,884 / 24,378,052 |
| JSC extra-memory after successful load, first load / swap     | 20,124,351 / 20,192,161 | 11,741,555 / 11,797,257 |
| JSC extra-memory after unload, first load / swap              | 11,754,385 / 11,804,881 |   3,371,589 / 3,409,977 |
| JSC extra-memory after cancelled load disposal                |               4,472,334 |               3,422,157 |

Extra-memory readings are absolute process samples, after three event-loop/GC
turns at steady/unload sites, not an exhaustive high-water measurement. GC and
temporary async references affect the numbers. The queue records submitted
payload lifetimes; it does not claim that the driver retains exactly that many
bytes. The fake device counts logical slot bytes but allocates no GPU memory.
The fresh release consumer repeated the corrected series with the same
submitted-byte ceiling and completed-upload counts.

## Genuine bound and remaining limits

For one serial default binding stream, outstanding upload work is at most one
tensor upload, including any f16 padding. Reader storage is the assembled range
plus its four-chunk cache and active range reads; no all-parts array accumulates.
Transforms can materialize several inputs/shared outputs, and callers can issue
concurrent ranges. Therefore this is **not** a constant-byte host/driver bound
independent of the largest tensor/transform, nor a checkpoint-size-independent
bound for arbitrary custom sinks or HTTP servers that ignore Range.

The existing adapter still caps IPC bodies per source at 8 MiB (four 2 MiB reads).
The final installed reader repeated the 32 MiB fixture measurement: four active
IPCs, 8,388,608 requested bytes. Neither bound includes base64 strings or driver
allocations.

Bun exposes no `navigator.gpu` here (observed `gpu: false`). Physical GPU,
full D1/Omni peak/steady/cancel/swap load latency and full-model residency are
**not measured** by these one-shot probes. D1's required 268,435,456-byte CPU
embedding remains; the earlier real-Desktop residency evidence is not relabeled
as a new measurement. Native service/Fallow reload, session reopen, reconnect,
renderer replacement/source retention, idle/active CPU and M6 query/render
qualification still require the integrated host path. No live bundle was built,
window reloaded, server restarted or profile created. Unknown host attribution
and uninstalled host patches remain limits, not leak closure.

## Checks and setup

Upstream setup was `pnpm install --frozen-lockfile` in the authorized exact-base
auxiliary checkout, using Node `v26.9.0` and pnpm `11.10.0`. LAZERS used its
existing Bun toolchain plus `bun install --ignore-scripts` for the committed local
pin. No home configuration, SDK, model download or exported variable was added.
The original package used for A/B came from the existing Bun cache, copied into
an owned temporary folder with a dependency symlink; the cache was not edited.

Passing upstream commands and outputs are recorded in `evidence/unit.log` and
`toolchain.json`. The retained format/lint/typecheck and pack commands passed;
pack's tsdown deprecation and generated `.d.ts` parser warnings remain explicit.
No GPU test was substituted with a mock and labeled physical.

LAZERS checks actually run:

- `bun test --timeout 120000 ./test/resource-qualification/ scripts/verify-runntime-contribution.test.ts`:
  29 pass, 0 fail, 152 assertions (before adding the release probe).
- `bun test --timeout 120000 ./test/resource-qualification/staging.test.ts`:
  initial and post-lint-lifetime-scope runs each 1 pass, 0 fail, 18 assertions.
- `bun test --timeout 120000 scripts/release-package.test.ts`: first failed on the
  temporary Vite config's CommonJS interpretation; `.mts` fixed it. Second
  failed on a missing TypeGPU peer in the fresh consumer; declaring the existing
  exact TypeGPU version as a runtime dependency fixed it. Third run passed:
  isolated real builds, install, exports/assets, no native binaries, Review
  producer smoke and corrected installed staging behavior. No failure is waived.
  A fourth run also passed after extracting/reusing the production installed-smoke
  function; its output is retained in `evidence/package-final.log`.
- `bun check`: passed in 1,953 files before packaging, then in 1,955 files after
  the package changes.
- Scoped `bun fmt` and `bun lint --fix`: passed. A new unused-assignment warning
  in the probe was repaired by ending the lazy state-dict's lexical scope.
- `bun scripts/verify-runntime-contribution.ts --stage bounded-staging --repository /Users/tjw/Documents/ChatGPT/runntime.worktrees/lz314-bounded-staging-20261130`:
  passed; one exact-base patch reconstructed, six retained evidence kinds.

The standalone raw-pack / consumer-install experiments failed with ENOENT for
both relative and `file:` tarball locators, including a bundled relative locator.
Bundling under the real package version succeeded; the final release regression
uses that existing staging correction and verifies actual corrected behavior.
Runtime owns the full acceptance rerun and follow-up audit. Prior quality failure
TS18048 and its `c0a98cfe4` repair remain in the adapter report.

Audit history `ed5e17c7-a30b-4047-801f-0021cd718cb3` and follow-up
`353fe8fa-8e03-4a9c-9089-5081ac3c8fd8` were read. The inherited adapter `read`
estimated-coverage/CRAP finding is recorded as retained, not suppressed; this
continuation does not change that implementation or claim a score improvement.

### Exact focused command ledger

In the auxiliary source checkout:

- `pnpm --filter runntime exec vitest run --project unit test/core/nn/loadStateDict.test.ts test/core/weights/safetensors.test.ts --reporter=verbose`:
  original production, added regressions: exit 1, 136 pass / 5 fail.
- `pnpm --filter runntime exec vitest run --project unit test/core/nn/loadStateDict.test.ts test/core/nn/module.test.ts test/core/nn/layers.test.ts test/core/weights/safetensors.test.ts test/core/weights/gguf.test.ts test/core/weights/transforms.test.ts --reporter=verbose`:
  two corrected runs, each exit 0, 355 pass; the second adds explicit uploaded-value assertions.
- `pnpm exec prettier --write packages/runntime/src/core/weights/safetensors.ts packages/runntime/src/core/nn/loadStateDict.ts packages/runntime/test/core/weights/safetensors.test.ts packages/runntime/test/core/nn/loadStateDict.test.ts && pnpm exec eslint packages/runntime/src/core/weights/safetensors.ts packages/runntime/src/core/nn/loadStateDict.ts packages/runntime/test/core/weights/safetensors.test.ts packages/runntime/test/core/nn/loadStateDict.test.ts --fix && pnpm --filter runntime typecheck`:
  exit 0. Normal commit hooks repeated those required checks and passed.

In LAZERS:

- `bun fmt scripts/release-package.ts scripts/release-package.test.ts scripts/verify-runntime-contribution.ts scripts/verify-runntime-contribution.test.ts test/resource-qualification vendor/runntime/README.md contributions/runntime/bounded-staging/evidence/toolchain.json && bun lint --fix scripts/release-package.ts scripts/release-package.test.ts scripts/verify-runntime-contribution.ts scripts/verify-runntime-contribution.test.ts test/resource-qualification && bun check`:
  exit 0, with the new probe unused-assignment warning described above.
- `bun fmt test/resource-qualification/staging.probe.ts && bun lint --fix test/resource-qualification/staging.probe.ts && bun test --timeout 120000 ./test/resource-qualification/staging.test.ts`:
  exit 0, no lint problems, 1 test passed after the lifetime-scope repair.
- `bun fmt scripts/release-package.ts test/resource-qualification/package.probe.ts && bun lint --fix scripts/release-package.ts test/resource-qualification/package.probe.ts && bun test --timeout 120000 scripts/release-package.test.ts`:
  exit 0, no lint problems, 1 test passed after reusing the production smoke owner.
- `bun test/resource-qualification/staging.probe.ts`: corrected measurements passed
  before and after the lifetime-scope repair; final raw series retained.
- `bun test/resource-qualification/staging.probe.ts file:///Users/tjw/.bun/install/cache/@T@sha512-864aa5cb7c8d02eacfb1dce10bfd8724@@@1/dist/zoo/index.mjs`:
  initial direct-cache import failed (no adjacent TypeGPU dependency).
- `bun test/resource-qualification/staging.probe.ts "file://$scratch/baseline/dist/zoo/index.mjs"`:
  three successful baseline measurements, with the copied original package and
  adjacent dependency symlink described above; final matched raw series retained.
- `bun pm pack --ignore-scripts --destination "$scratch"` followed by
  `bun add --ignore-scripts "$scratch/opencode-lazers-0.2.1.tgz"` in a fresh
  consumer: failed for the raw development manifest, both without and with bundling.
  The smaller `file:`-locator fixture also failed; the real-version bundled fixture
  installed successfully. These exploratory fixtures were removed.
- `bun fmt contributions/runntime/bounded-staging design/reviews/resource-qualification vendor/runntime/README.md && git diff --check`:
  exit 0. Subsequent formatting of refreshed raw JSON and its manifest also passed;
  contribution digests were regenerated after formatting and reconstruction passed again.
