# Initial GUI stream recovery — 2026-11-29

Regular Desktop Tasks stayed at `RPC is unavailable: lazers.streams` after the integrated plugin reload. Its Retry action did not recover the mounted panel. The registered native stream worked; native View → Reload restored the panel. This exposed an initial-open recovery gap in `createStream()`.

`src/streams/gui.ts` previously skipped both resync and lease recovery whenever `opening.opened` was false. A failed first `transport.open()` therefore had no automatic recovery path. The correction records failure on that opening, reopens on resync or the existing lease check, and preserves the anchor. A pending opening does not start another request. Cleanup and retired-response guards remain in place. No timer, runtime gate or model-route change was added.

Both new real-reader/Solid regressions failed before the correction: each expected a second open but observed only one. They pass afterward. The resync test sends two resync events while recovery waits and confirms one replacement open, tail position, cleared error and one server stream. The lease test sends no resync and recovers on the existing `STREAM_LEASE_MS / 3` cadence.

Checks:

- `bun test --timeout 120000 test/streams/gui.test.tsx src/streams/gui-transport.test.ts`: 12 pass, 0 fail, 54 assertions.
- `bun run verify`: pass; automatic formatting/lint, source-read checks and types.
- `bun run build:gui`: pass, including GUI bundle evaluation.
- `git diff --check`: clean.

The driver loaded the corrected GUI in the regular Desktop. A subsequent native service reload returned in 1,417 ms. Tasks remained populated with LZ-290 and LZ-299 running without clicking Retry or reloading the window afterward. Radar showed the same two workers and 48 flows over two minutes. This walkthrough did not force every initial-open race; the injected failing-baseline tests cover that path.

The LZ-292 registered `projects.setup` stream returned active revision 1, 15 stored proofs (14 proven, 1 failed), and zero rows for an unknown project. `projects.list` retained `loaded: true` after reload. Temporary driver streams were closed. These counts describe stored setup proofs, not fresh command execution.

LZ-302's integrated failed-provider probe returned one and two subscriptions within 40 ms for one and two failed providers respectively. The live `heap.jsonl` sample at `2026-11-29T05:29:20.621Z` had four native type groups, each with one subscription and zero gaps. Handover counts were 1, 1, 6 and 6. These are live subscription observations, not a claim that the separate renderer memory failure is fixed.

The first reload attempt also returned a host `DirectoryNotFoundError` for the removed `lz296-integration-review` location. A subsequent inventory contained no absent directories; retry succeeded. No directories were recreated and no production SQL was changed. Managed review cleanup should reuse `retireWorktreeLocation` before removal; the driver reported this to the existing LZ-305 owner.
