# OpenCode session-store observer ownership

`stores.patch` fixes `createSessionStore()` in OpenCode's
`packages/app/src/runtime/plugin/stores.ts`. It does not change LAZERS APIs,
persisted data, store retention policy or window navigation.

## Reproduction

The installed OpenCode 2.4.1 source map contains the original TypeScript. Its
`createSessionStore()` starts a `createRenderEffect()` in its caller's owner.
`PluginHost` calls `effect.instance.prepare()` outside the plugin root;
`prepare()` creates the session stores. `store.dispose()` disposes the opened
stores through `transitionSessionStore()`, but not that observer. The observer
continues reading `input.sessions.list()` and `input.sessions.current()`. Its
captured `input.owner` retains the retired plugin root and context.

The measured renderer retainer ends at this observer's `fn`. The heap location
maps to `stores.ts`'s `createRenderEffect` through the installed
`main-ClxYhpt0.js.map`. The retired context retains `windowEntry`, `setup` and the
compiled GUI source. OpenCode v2.4.2 has the same `stores.ts` and `host.tsx` code.

A dedicated Bun process used the extracted, original `stores.ts`, its actual
`session-store-machine.ts` and `store-machine.ts`, and Solid's browser runtime.
Only the unused persistence import was stubbed. It created 20 stores under a
surviving host owner, disposed each store and plugin owner, changed the native
session-list signal, then collected garbage after task boundaries.

| Source           | Reads after disposal | Retained plugin owners |
| ---------------- | -------------------: | ---------------------: |
| Installed source |                   20 |                     20 |
| `stores.patch`   |                    0 |                      0 |

The patch gives the watcher an explicit root and stops that root in the existing
`dispose()` operation. The observer no longer depends on the caller's owner for
cleanup. The session-store state machine still disposes every opened store.

## Deployment boundary

This is an OpenCode host correction. LAZERS cannot dispose a private host
observer through its public plugin context; since `src/session-stores.ts` it
creates none, because it opens session stores through `ctx.storage.store`. The patch is prepared and tested;
it is **not installed in the signed OpenCode application**. No installed archive
was modified and no window reload was added or performed for this repair.

Apply and test the patch in an OpenCode source checkout before distributing a
host build. Do not replace the correction with mutation of private Solid owner
fields from LAZERS. Activating a different Desktop build or reloading its window
requires the user's request.

Private probe and source-map artifacts remain in the ignored `.cache/driver/`.
Heap snapshots contain application data and must not be published.
