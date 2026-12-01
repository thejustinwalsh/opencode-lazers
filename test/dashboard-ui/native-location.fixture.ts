/** Pinned 2.4.2 location lifecycle, using a private socketless OpenCode host. */
import assert from "node:assert/strict"
import { mkdirSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { Effect, Exit, Scope } from "effect"
import { OpenCode } from "@opencode/client"
import { EmbeddedHost } from "../../node_modules/@opencode/sdk/dist/internal/host.js"
import { Streams } from "../../src/streams/contract.ts"

const root = realpathSync(process.argv[2]!)
const directory = join(root, "checkout")
mkdirSync(directory)
const owner = Effect.runSync(Scope.make())
const feed = new AbortController()
try {
  const host = await Effect.runPromise(
    EmbeddedHost.create({
      app: { version: "2.4.2" },
      database: { path: join(root, "native.sqlite") },
      config: { directory: join(root, "config"), project: false, claude: false, content: "{}" },
      models: { fetch: false },
      fs: { filewatcher: false },
    }).pipe(Effect.provideService(Scope.Scope, owner)),
  )
  const client = OpenCode.make({ baseUrl: "http://embedded.local", fetch: host.fetch })
  const location = { directory }
  const loaded = async () =>
    (await client.debug.location.list()).some((entry) => entry.directory === directory)
  await client.location.get({ location })
  assert.equal(await loaded(), true)
  const signal = AbortSignal.any([feed.signal, AbortSignal.timeout(10_000)])
  const events = client.event.subscribe({ signal })[Symbol.asyncIterator]()
  assert.equal((await events.next()).value?.type, "server.connected")
  const shutdown = (async () => {
    for (;;) {
      const { done, value } = await events.next()
      assert.ok(!done, "host ended its event stream before announcing shutdown")
      if (value.type === "location.shutdown" && value.location?.directory === directory)
        return value.location
    }
  })()
  await client.debug.location.evict({ location })
  assert.deepEqual(await shutdown, location)
  assert.equal(await loaded(), false)
  // The real RPC router loads the location even when the method is not registered.
  await assert.rejects(client.rpc(Streams).operatorScope({ target: { kind: "all" } }, { location }))
  assert.equal(await loaded(), true)
  console.log("PASS native inventory, shutdown event, and scoped RPC reload")
} finally {
  feed.abort()
  await Effect.runPromise(Scope.close(owner, Exit.void))
}
// The pinned embedded SDK retains process handles after its scope closes.
process.exit(0)
