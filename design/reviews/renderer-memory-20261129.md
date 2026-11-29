# Regular Desktop renderer memory — 2026-11-29

The long-lived renderer still has a memory failure. D1 also deliberately retains a CPU embedding table. Neither observation proves a new ruNNtime regression.

## Crash and restart

The regular Desktop renderer exited with signal 5 at `2026-11-29T04:56:50Z`. The OpenCode service and native workers continued. The driver exported logs and relaunched the regular Desktop without creating another profile or changing model settings.

`src/webgpu/runtime.ts`'s `heap()` reads `performance.memory.usedJSHeapSize` and `jsHeapSizeLimit`. Its inference trace for request `c7a8728f-3def-4f16-9096-25e39b03350f` recorded:

| Field            |         Bytes |
| ---------------- | ------------: |
| `jsHeapBytes`    | 4,731,711,031 |
| `heapLimitBytes` | 4,395,630,592 |

These are renderer heap counters, not GPU residency or total process memory. The crash coincides with heap pressure; the OS crash stack does not identify a retaining object or establish the complete cause.

Private diagnostic artifacts remain outside tracked source:

- `/Users/tjw/Downloads/opencode-debug-20261129T045811.zip`
- `/Users/tjw/Library/Logs/DiagnosticReports/OpenCode Helper (Renderer)-2026-11-28-235721.ips`
- `.cache/driver/d1-fresh-load-20261129.heapprofile`
- `.cache/driver/d1-repeat-20261129.heapprofile`
- `.cache/driver/d1-retainers-20261129.heapsnapshot`

Do not publish heap snapshots: they contain live application data.

## Fresh regular Desktop observations

A fresh local D1 question completed in 4,551 ms, including load. The subsequent single-question comparison completed all 72 requests across four models, including 18 local D1 requests. After diagnostic garbage collection, DevTools showed 277 MB for the main renderer. A later repeated-input run completed 18 more D1 requests in 12,746 ms total. The later snapshot showed approximately 517 MB.

These are different residency/time points with native integrations and GUI updates continuing. Their difference does not establish per-request leakage. Neither run reproduced the old renderer's 4.73 GB heap. Fresh-run success does not qualify long-lived stability.

## Proven CPU allocation

The later heap snapshot contains one `system / JSArrayBufferData` allocation of **268,435,456 bytes (256 MiB)**. Its incoming reference chain is:

```text
D1 model.encoder
  → Trunk.embed_tokens
  → Embedding.weight
  → CpuParameter._data
  → Float32Array
  → ArrayBuffer
  → backing_store (268,435,456 bytes)
```

The snapshot's minified classes are `qO` (model), `lCe` (trunk), `sD` (embedding) and `WE` (CPU parameter). The properties above establish identity without relying on class-name guesses.

The exact installed ruNNtime pin, `625c05e0834753302aef41a122e7121f6c6e3276`, declares in `packages/runntime/src/zoo/d1/model.ts`:

```ts
vocab: 65536,
hidden: 1024,
// Trunk
readonly embed_tokens = new nn.Embedding(D1.vocab, D1.hidden, { device: 'cpu' });
```

`packages/runntime/src/core/nn/layers.ts`'s `Embedding` creates a `CpuParameter` for that option. `Embedding.gather()` reads its CPU table; `Embedding.forward()` uploads only selected token rows. Therefore this is a CPU-resident weight table, **not a redundant full CPU copy of an uploaded GPU table**. Its FP32 size is `65536 × 1024 × 4 = 268435456` bytes.

`git blame` attributes this declaration to `4e887c81` from November 5. [The November 15 measurement](runntime-desktop-memory-20261115.md) already records the same 268,435,456-byte CPU table. [The Q8 conversion notes](../../contributions/runntime/d1-q8/README.md) state that the token embedding remains floating point. This CPU residency is existing behavior, not a newly introduced regression. Eliminating resident CPU weights remains incomplete for D1.

The snapshot also contains four approximately 36.24 MB plugin-source strings. This proves source retention at that instant, not an unbounded reload leak or the cause of the earlier crash. Allocation sampling attributes roughly 7 MB to tokenizer JSON parsing and approximately 4 MB to token maps during the later capture; samples are not a complete heap accounting.

## Remaining diagnosis

The D1 table explains 268 MB, not the complete 4.73 GB pre-crash heap. Determine retained growth across repeated requests and GUI generation replacement with residency recorded at every sample. Check unload by object reachability and GPU disposal, rather than treating a low post-restart heap as a fix. No production memory correction landed in this observation.

A GPU-resident embedding would move this table out of the JS heap but still consume unified memory. A disk-backed row reader could reduce resident weight bytes; Omni already uses that pattern. Neither correction alone explains or closes the long-lived renderer failure.
