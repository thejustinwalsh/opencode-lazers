# Renderer memory and lifecycle corrections — 2026-11-29

LAZERS lifecycle corrections are implemented for GUI subscriptions, Changes
readers, inference, audio controls, keyboard bindings and the settings-read
cache. A separate OpenCode host observer leak is reproduced with a tested
source patch. That host patch is not installed. LAZERS now avoids the observer
through public storage ([Public session storage](#public-session-storage-replaces-the-leaking-host-observer));
a post-activation Desktop heap sample is pending. Do not claim that the whole
Desktop retention failure is closed.

No production automatic window reload was found in `src/` or `scripts/`.
Window reloads require a user request. They are not memory recovery.

## Controlled renderer measurements

[The aggregate](renderer-memory-series-20261129.json) records seven heap
snapshots from the regular OpenCode 2.4.1 Desktop at source `7999c3fbb`. Every
phase has the same pinned D1 model and one 268,435,456-byte CPU embedding table.
Native workers continued. These are sums of heap-snapshot node self sizes,
including native backing stores, not physical GPU memory or process RSS.

| Phase                               | Snapshot self bytes | ArrayBuffer bytes | GUI source bytes | Source strings |
| ----------------------------------- | ------------------: | ----------------: | ---------------: | -------------: |
| Warm D1                             |         542,645,032 |       269,168,955 |      181,265,708 |              5 |
| After 18 repeated questions         |         544,940,432 |       269,168,507 |      181,265,708 |              5 |
| After 36 repeated questions         |         546,305,767 |       269,171,403 |      181,265,708 |              5 |
| Equivalent GUI replacements         |         722,250,888 |       269,455,347 |      326,279,196 |              9 |
| Fresh inspector session             |         709,228,041 |       269,457,163 |      326,279,196 |              9 |
| More equivalent GUI replacements    |         963,960,386 |       269,887,055 |      543,798,800 |             15 |
| Earlier manual window-reset control |         424,904,018 |       269,030,167 |       72,506,348 |              2 |

Thirty-six D1 questions added 3,660,735 snapshot bytes and 2,448 ArrayBuffer
bytes. Equivalent GUI replacements added retired source generations rather
than model copies. Closing and reopening DevTools did not release those
sources. The earlier manual window reset released 539,056,368 snapshot bytes;
it is a diagnostic control, not a product fix or an automatic action.

## Implemented LAZERS corrections

- `rpcStreamsTransport()` aborts its event subscription when its last listener
  leaves. Its retry wait ends on abort. Immediate resubscription gets a new
  controller; completion of the old iterator cannot clear the new one.
- `ReviewSession.dispose()` removes its parent listener, aborts work and clears
  source texts, built diffs, views, versions, row signals and `onItem`. Its parent
  callback uses a `WeakRef` because the parent does not own a closed reader.
  Solid cleanup disposes the reader; an already-aborted parent prevents startup.
- `createInferenceRuntime()` calls the existing idempotent `dispose()` on Solid
  owner cleanup as well as context abort. Disposal stops its timer, removes its
  parent listener and clears transcript callbacks. `ExclusiveModels` and the
  lease/disposal handshake retain strong ownership until GPU cleanup completes.
- `registerDictation()`, `registerReadAloud()` and `modifierTracker()` stop their
  operations and remove listeners on Solid owner cleanup. Keyboard disposal
  clears handler arrays and removes the tracker entry, even before context abort.
- `readFeatureSettings()` weakly keys object, function and unregistered-symbol
  authorities. Fixed primitive authorities retain shared polling behavior.
  Existing ephemeral strong-key entries migrate without changing stored settings.

The new regressions failed before their corresponding corrections. The cache
collection probe retained 20 of 20 discarded authorities before the correction
and zero afterward. The shared-read test still coalesces 54 concurrent polls.
The affected suite passes 69 tests / 383 assertions across 13 files. It includes
real-frame stream remounts, the 31-file registered Changes renderer lifecycle,
owner-only audio cancellation, and inference loss/disposal fault injection.
`bun run verify` passes with existing lint warnings and no errors.

### Completed-operation listeners

Three further counterexamples retained callbacks on a still-live caller signal:

| Operation                                   | Before correction                                                                                 | Corrected ownership                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `PlanningReviews.sleep()`                   | A completed review left 27 abort listeners in the reproduction. Each finished poll added another. | Both timer completion and cancellation remove the listener and clear the timer.                    |
| `DesktopInferenceRelay.watchEvents()`       | Three event subscriptions observed 0, 1 and 2 inherited abort listeners.                          | Each retry wait removes its listener before reconnecting; the three counts are now 0, 0 and 0.     |
| `ProjectIndex.taskContext()` → `compress()` | A successful source read left one abort listener after its worker ended.                          | The existing worker teardown also removes the caller listener on success, failure or cancellation. |

The regressions use real `AbortSignal` objects and `getEventListeners()`, not
synthetic counters. The source regression exercises Repomix compression in its
actual worker twice under the same surviving signal. The planning and relay
regressions also exercise the public operation rather than private wait methods.
All three failed before their corrections. No window reload, new execution
deadline, model eviction policy or weak GPU ownership was introduced.
The composed regression run passes 71 tests / 345 assertions across 11 files,
including stream transport, Changes reader, settings cache and inference runtime
lifetime tests. `bun run verify` and both product bundles pass.

### Regular Desktop load and disposal

The canonical bundles were rebuilt and the existing service reloaded through
`client.location.reload()` in 1,807 ms. Both existing worker session IDs stayed
active. No window reload occurred. The real pinned D1 request completed in
4,333 ms with 83 input tokens and the same `names_code` answer as the earlier
series (`0.31278198261323054`).

The driver used the existing **Unload from GPU** action, without changing the
15-minute keep-alive preference, then captured a fresh heap:

| State                 | Snapshot self bytes | ArrayBuffer bytes | D1 CPU tables | GUI source bytes |
| --------------------- | ------------------: | ----------------: | ------------: | ---------------: |
| D1 loaded             |         686,110,676 |       269,459,419 |             1 |      290,037,904 |
| After explicit unload |         405,139,836 |           576,059 |             0 |      290,037,904 |

Disposal released 280,970,840 snapshot bytes, including the entire D1 embedding
table. The identical source retention before and after model unload separates
that host leak from model residency. These snapshots still do not measure
physical GPU memory. During profiling the indicator briefly showed a timeout
and returned to Available without a driver reload. DevTools is closed; the
model is unloaded and loads on the next request. Radar still shows both workers.

### Repeated regular-Desktop panel switches

At source `f83618092`, the operator switched Radar → Changes → Radar four
times over LZ-285's real 31-file retained comparison. Every Changes visit showed
Attempt / Newest retained attempt and 31 files; Radar continued to show two
running tasks and the registered Auditor. No window reload or model load occurred.

| State                          | Snapshot self bytes | ArrayBuffer bytes | GUI source bytes | Source strings |
| ------------------------------ | ------------------: | ----------------: | ---------------: | -------------: |
| Before switching               |       1,125,386,551 |         2,305,831 |      942,652,380 |             26 |
| After switching, back on Radar |       1,131,455,953 |         2,187,527 |      942,652,380 |             26 |

The 6,069,402-byte increase includes compiled instructions/bytecode and DevTools
network resources; ArrayBuffer storage decreased by 118,304 bytes. These four
cycles do not prove the absence of a smaller panel leak. The dominant retained
allocation is compiled GUI source, not weights. Three sampled source strings
still have the native observer → `input.owner` → plugin context → `windowEntry`
retainer path described below. That host correction remains necessary.

The operator saved the two raw snapshots privately, cleared the DevTools profiles
and closed DevTools. A transient local-inference timeout during snapshot capture
returned to Unloaded without intervention. The regular Desktop remains on Radar;
native worker work was preserved. Aggregate measurements are in the linked JSON.

### Retained stream handles and closed windows

Four additional lifetime regressions failed against the preceding implementation:

| Owner                                       | Retained allocation or callback                                                                    | Correction                                                                                                                                                       |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openStream()` after `close()`              | The closed handle's `shared` reference kept its triple-buffer `SharedArrayBuffer` alive.           | Notify the pump, then clear `shared`, pending acknowledgements and the first-frame callbacks. Closed handles no longer accept new listeners.                     |
| `createStream()` after Solid disposal       | The returned accessors still exposed the last decoded rows and their frame storage.                | Clear the row and status signals on owner disposal. Preserve rows across ordinary option changes; reject late frames through the existing retired-opening check. |
| `PagedStreamReader` after a successful page | `opening` retained the fulfilled promise and its encoded frame.                                    | Clear the promise in `finally`. Keep a request flag so a lost open response still receives cleanup, including an open in flight during close.                    |
| `setupMain()` after a window closes         | Each window's listener cleanup was retained in the plugin-wide cleanup list until plugin shutdown. | Store window cleanup by ID; remove listeners and that entry at window close. `RendererActivity.unwatch()` also releases its throttling reference.                |

The allocation regressions use `WeakRef` plus garbage collection after task
boundaries while keeping the public stream/reader handle alive. Both retained
allocations become collectible after the correction. The GUI regression keeps
its accessors alive, disposes the actual Solid owner and delivers a late frame;
rows stay empty. The native main regression checks that closing one window
removes its listeners while leaving the other window's listeners installed.

The combined regression run passes 49 tests / 231 assertions across nine files.
A further lost-open-response regression passes in the four-test paged-reader
suite. Formatting, lint autofix and typechecking pass; both bundles build.
These measurements cover the named lifetimes. They do not establish that no
other allocation can leak, and they do not repair the separate host observer
below. No automatic window reload is implemented or used.

### In-flight stream cancellation

`rpcStreamsTransport.close()` previously sent a close request without cancelling
the stream's pending open, read, slide or seek request. Each stream now owns an
abort controller. Closing it aborts those calls and removes the controller;
other streams and the parent transport remain usable. A close during an awaited
location-readiness check also prevents the subsequent open request.

`createStreamsService.open()` previously resumed asynchronous source admission
after service disposal and allocated another reader. Disposal now prevents new
allocation, including that continuation, and releases a source already admitted.
The registered Effect handler passes its interruption signal into `open()`;
interruption while waiting for a first frame closes the reader and removes its
entry. Its temporary abort listener is removed when that wait ends. Cleanup of
an older open only removes its own entry, not a replacement under the same ID.

Four new regressions reproduce these cases. The existing test that reopened a
disposed registration now asserts rejection. The focused run passes 14 tests /
68 assertions. No window reload, new inference timeout or worker restart is part
of this correction. This fixes the named plugin lifetimes; it does not establish
the cause of the separately observed Desktop request-queue stall.

### Shared plan schema stays outside the Git implementation

The three registered Trajectory DOM tests failed during module evaluation:
`runner/schema.ts` imported `PlanWorkspaceBindingSchema` from `binding.ts`, which
imported `gitAsync` from `artifacts.ts`. The browser bundle evaluated the latter's
top-level `promisify(execFile)` through Vite's externalized Node stub.

`plan-workspace/contract.ts` now owns the shared schema without Node imports.
`binding.ts` re-exports the same schema for existing consumers and retains actual
filesystem, repository and branch checks in `capturePlanWorkspace()` and
`observePlanWorkspace()`. Shared path syntax accepts POSIX roots and Windows
rooted/drive paths; it does not authorize or resolve a workspace.

All three browser tests and seven native plan-workspace tests pass. The composed
stream, Trajectory and plan-workspace run passes 152 tests / 3,409 assertions
across 22 files. `bun run verify` passes with 120 existing warnings and no errors.
This removes server Git implementation dependencies from that shared contract;
it is not a measurement of process RSS or GPU memory.

### Service memory capture and Desktop request stall

The native service remains a separate memory investigation. Its
`diagnostics/heap.jsonl` sample at `2026-11-29T09:40:12.852Z` reported
2,081,953,318 heap-used bytes and 1,020,802,707 external bytes. The sample's
`locations: 491` is a cumulative load counter, not 491 active locations. Its
reader-pool inventory contained one current generation, two workers and zero
open streams; it does not establish retention of old reader pools.

One supported `client.debug.heapDump()` call ran for 25,010 ms and returned a
zero-byte snapshot. [The receipt](service-memory-capture-20261129.json) therefore
records `snapshotUsable: false`. No retained-object attribution can be made from
that file. The returned memory counters were lower after the operation; that
alone does not establish a leak fix. Do not repeat large failed captures or use
automatic window reloads as recovery. Bun's documented large-snapshot failure is
[issue #46877](https://github.com/oven-sh/bun/issues/46877).

The separately reproduced Desktop request-queue finalization defect and its
tested host patch are [documented here](../contributions/opencode-request-queue-finalization/README.md).
Both host corrections remain uninstalled. The stream and shared-schema fixes
were built and activated through `client.location.reload()` at Unix millisecond
`1795944868034`, in 3,702 ms, with the same active native session IDs before and
after. This was a service operation, not a window reload. Desktop still showed a
pending Trajectory read after Retry; no successful live-panel recovery is claimed.

### Late results and retained host runtimes

`openHostStream.close()` cleared its frame but retained the pager and unsubscribe
closure. A closed handle therefore kept the pager's project runtime alive.
The collection regression keeps that handle alive, closes it and collects after
ten task boundaries. Before the correction its 1 MiB runtime remained reachable;
after clearing the pager and unsubscribe references, the runtime is collectible.
The initial anchor is captured separately so the queued open does not retain the
whole options object and its runtime.

An in-flight host page could also restore a closed stream's frame. Reads now
check cancellation before and after the host await. Regressions cover initial
open, slide and refresh; no late result restores rows. Closed streams reject
new subscriptions.

`ReviewSession.load()` could publish a late inventory page after `dispose()`
cleared its files and diff placeholders. Inventory callbacks, exact inventory
responses and publication now check the read lifetime. Source-text completion
also checks cancellation before changing its view. The late-page regression
failed before the correction and now keeps the disposed session empty.

`PagedStreamReader.close()` awaited an open before calling the transport close
that cancels that open. It now calls close first, waits for the pending open to
settle, then reconciles any late allocation with an idempotent second close.
The cancellation-order regression failed before the change. Existing lost-reply
and late-open tests still prove that server allocations are removed.

`createHighlighterRecovery()` refuses subscriptions through a released lease.
Its regression previously received three callbacks from subsequent pool
lifetimes and now receives none.

The combined run passes 337 tests / 3,822 assertions across 70 files, including
the registered 31-file Changes renderer. `bun run verify` and both bundles pass.
No full-window reload call exists in production `src/` or `scripts/`; none was
added or used. These probes close the named plugin lifetimes. They do not repair
the separate OpenCode host observer and request-queue defects below.

### Closed database-reader handles

`ReaderPool.attach()` returned a handle that retained its `Tracked` record after
stream close, pool shutdown, or permanent worker failure. Removing the record
from `tracked` did not release `request.filter`, `listener`, the last anchor or
unanswered commands while that public handle remained reachable.

`retireStream()` now clears those references through all three existing close
paths. The failed-worker path saves the listener only long enough to deliver its
terminal failure; closed handles cannot restart the failed stream. Active streams
keep their callbacks and worker-restart behavior.

Two collection regressions failed before the correction. All three retirement
regressions now collect both a 1 MiB listener owner and a 1 MiB filter while keeping
the handle alive. The complete stream suite passes 149 tests / 3,311 assertions.
`bun run verify` passes with 119 existing warnings and no errors. No window reload
is part of this correction.

## Public session storage replaces the leaking host observer

`PluginHost.prepare()` calls `createSessionStore()` once per declared `Store.session`. LAZERS
declared five. The observer starts in that call and only there; a definition without session stores
has none. Its `open` is the public `ctx.storage.store(name, { scope: { session } })`, which binds to
the caller's owner, waits for the session location and resolves the same stored key.

`withSessionStores()` ([`src/session-stores.ts`](../../src/session-stores.ts)) makes that public call
under the setup owner. `globalStores()` keeps session stores out of `Plugin.define({ stores })`.
Panels still read `ctx.stores.<name>(session)`. Keys, schemas and values are unchanged, so there is
no migration. No host object is mutated.

| Probe: 20 replaced instances, surviving host signals | Reads after disposal | Retained |
| ---------------------------------------------------- | -------------------: | -------: |
| Host `createSessionStore()` (existing control)       |                   20 |       20 |
| `withSessionStores()`, 1 MiB per instance            |                    0 |        0 |

The second row uses a fake `ctx.storage` and `ctx.sessions`; it does not run the host's `persisted()`.
Only a regular Desktop heap sample can show that compiled GUI sources stop accumulating. Instances
replaced before this build keep their host observers until the window ends.

## Late work after release

Each row failed before its correction. Probes use real threads, signals and databases.

| Owner                            | Defect                                                                                                           | Correction                                                                                              |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `rpcStreamsTransport`            | A late `slide`, `seek`, `read` or `touch` after `close` made a controller that nothing removed.                  | Only `open` starts a lifetime. Late calls reject without an RPC. One composite signal serves a stream.  |
| `openStream.move`                | A command refused with op 0 waited forever under key 0.                                                          | Op 0 rejects.                                                                                           |
| `ReaderPool.close`               | A first frame or move already in flight was never answered.                                                      | Each retired stream receives its `failed` message. Automatic worker restart is unchanged.               |
| `createThreadedDecisionWorker`   | Each settled call left its abort listener (3 of 3 calls); a refused post stayed pending; close kept price reads. | Settlement removes the listener; a refused post is dropped; close and worker death abort price reads.   |
| `EffortWorker`                   | Price inputs arriving after the last release started a worker that nothing ends.                                 | A closed worker refuses to start.                                                                       |
| `wasmFallowAnalyzer` module copy | A dropped copy kept its analysis and helper threads.                                                             | `acquireFallowAnalyzer()`: each location and each core holds it; the last release ends the idle thread. |
| `registerProject`                | Work after core disposal reopened the closed repository; no owner releases that connection.                      | It checks `repository.isClosed` after each await.                                                       |

Native thread counts after each of six evaluated, used and dropped module copies:

| Fallow ownership                    | Copy 1 to copy 6       |
| ----------------------------------- | ---------------------- |
| Never released (previous behavior)  | 35, 39, 43, 46, 50, 54 |
| Released                            | 33, 33, 33, 33, 33, 33 |
| Request running and late at release | 31, 31, 31, 31, 31, 31 |

These are thread counts. They do not attribute service RSS.

### Inspected without a further finding

Every file with `addEventListener("abort")` also removes it, except the one corrected above and a test
fixture. Some sites were read in full; the rest were matched by add and remove counts only. Panel, lease, sampler, probe and audio intervals are cleared by their owner.
`joinNativeEvents` interrupts its fibers on leave. `openHostStream`, `ReviewSession`,
`PagedStreamReader`, `DecisionViews`, `CandidateBuilds` and the Radar layout worker retire cleanly.
`delegated-native-lifecycle` forks a detached fiber per event; the runner area is owned elsewhere and
was not changed or measured.

## Remaining, by owner

| Owner      | Case                                                                                                  | State                                                                     |
| ---------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Host       | `createSessionStore()` observer                                                                       | Patch uninstalled. LAZERS no longer creates one; other plugins still can. |
| Host       | `createRequestQueue()` slot kept after a synchronous throw                                            | Patch uninstalled. The public client has no slot release; no plugin fix.  |
| Unmeasured | Service growth: one process sampled 1,519 → 1,768 MB heap used and 11.7 → 12.2 GB RSS over 25 minutes | No retained-object attribution. `locations` is a cumulative counter.      |
| Unmeasured | Native GPU memory; post-activation GUI source count                                                   | Needs the regular Desktop.                                                |

### Checks

- Focused lifecycle run, 18 files: 107 pass, 1 fail. The failure was the old shared-frame collection
  probe, which asserted one `WeakRef`. It is intermittent on unchanged production code too (2 of 20
  with the new tests, 1 of 20 with the new production code and old tests, 5 of 14 and later 0 of 20
  with both, 0 of 14 unchanged). Nothing changed here runs before its assertion. JavaScriptCore scans
  stacks conservatively, so the cause is likely a stale stack word; that was not proven. The probe now
  retains eight handles: restoring the leak keeps 8 of 8 and fails; the corrected code passes.
- After that change: 33 pass, 0 fail, 179 assertions over the stream client, transport, pool and
  session-store files. `bun run verify` and both bundles pass.
- Earlier, before the late-release corrections: 345 pass over the stream and Changes reader suites.
- `core.test.ts` was intermittent before this work (2 of 8 with the unchanged `core.ts`): the reopened
  repository above. After the correction: 0 failures in 10 runs.
- A broad run over Tasks, Radar, Models, Trajectory, Audit and Core: 1,378 pass, 24 fail. It included
  the collection probe above, `one window and a continue marker` (also fails on the unchanged archive)
  and 22 Tasks and Trajectory panel cases. The panel cases were then reproduced alone: their fixtures
  faked `ctx.stores` without `ctx.storage`, so the new wiring threw at setup. The fixtures now serve
  session stores through `ctx.storage.store` and check the session; no assertion changed. The focused
  rerun passes (Tasks 19, Trajectory 3). The matched baseline run was stopped by the operator for swap
  pressure: interrupted, not passing.
- A clean archive with a frozen 2.4.2 install typechecks and passes Tasks 18 and Trajectory 3.

### Native verification after activation

1. Record the service PID, `heap.jsonl` memory and native thread count. Reload the service three times
   with a Fallow analysis between reloads. The thread count must not climb per reload.
2. Open Tasks, Trajectory, Radar, Models and Changes in one session. Saved selections and scroll must
   match those saved before activation. Close the tab, reopen the session and check again.
3. Replace the GUI bundle three times and take one heap snapshot before and after. Sources that were
   evaluated by this build or later must not accumulate.
4. Slide and seek a Trajectory, reload the service, and check that the panel recovers by itself.

## OpenCode host correction

The strong retainer path before public session storage is:

```text
native session signal.observers → observer.fn → input.owner.context
  → plugin context → windowEntry → setup → compiled GUI source
```

The observer maps to `createSessionStore()`'s `createRenderEffect()` in the
installed host source. `PluginHost` calls `prepare()` outside the plugin root;
`store.dispose()` stops opened stores but leaves the observer attached. A probe
using the actual extracted host module retains 20 disposed owners and executes
20 stale observers. Giving that watcher an explicit root and stopping it in
`dispose()` reduces both counts to zero.

[The host patch and reproduction](../contributions/opencode-session-store-lifetime/README.md)
are durable. OpenCode v2.4.2 contains the same affected host code. This correction
must land in OpenCode; LAZERS does not mutate private host owners or patch the
installed signed archive. Its activation and a post-fix Desktop heap series
remain pending. The whole Desktop leak is not closed by the LAZERS unit tests.

## D1 residency and prior crash

The actual pinned model is `LiquidAI/d1-omni-600M`, revision
`02b55d7076f15129e59ab3f94783f32c4b088674`, through ruNNtime
`625c05e0834753302aef41a122e7121f6c6e3276`.
`Trunk.embed_tokens` in `packages/runntime/src/zoo/d1/model.ts` uses
`new nn.Embedding(D1.vocab, D1.hidden, { device: 'cpu' })`. Its 65,536 × 1,024
FP32 table occupies 268,435,456 bytes. `Embedding.forward()` uploads selected
rows; this is not a duplicate full CPU copy of a GPU table. The snapshot chain
is `model.encoder → embed_tokens → weight → CpuParameter._data → Float32Array`.
[The November 15 report](runntime-desktop-memory-20261115.md) already records
this allocation. Moving it is a separate model implementation change, not the
fix for retired GUI generations.

The old regular renderer exited with signal 5 at `2026-11-29T04:56:50Z` after
several days. `src/webgpu/runtime.ts`'s `heap()` recorded
`jsHeapBytes: 4731711031`, `heapLimitBytes: 4395630592` and renderer lag of
2,186 ms. Those counters indicate heap pressure, not total GPU residency; the
OS stack does not establish the final allocation that caused the crash.

Private artifacts stay outside tracked source: the debug export at
`/Users/tjw/Downloads/opencode-debug-20261129T045811.zip`, the OS renderer crash
report, and the captures in `.cache/driver/`. The twelve completed private heap
captures, including the later lifecycle probes, are retained as
`*.heapsnapshot.gz`. Full decompression checked each gzip stream and its original
byte count before removing the uncompressed copy: 2,957,389,400 bytes became
692,935,089 bytes. `.cache/driver/heap-compression-20261129.json` records the
original and compressed paths. Decompress a capture before opening it in DevTools.
Do not publish heap snapshots or include them in release assets.
