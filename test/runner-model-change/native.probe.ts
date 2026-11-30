import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Effect, Exit, Scope } from "effect"
import { OpenCode } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/effect"
// The pinned SDK's embedded HTTP bridge is internal; no server or live service is started.
import { EmbeddedHost } from "../../node_modules/@opencode/sdk/dist/internal/host.js"
import { nativeHost, type NativeInboxClient } from "../../src/runner/native.ts"
import { TaskRepository } from "../../src/storage.ts"

const root = process.argv[2]!
const project = join(root, "project")
mkdirSync(project, { recursive: true })
const init = Bun.spawnSync(["git", "init", "--initial-branch=main", project])
assert.equal(init.exitCode, 0)
const calls: string[] = []
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL) => {
    const request = input instanceof Request ? input : new Request(input)
    assert.ok(
      request.url.startsWith("https://model-change.invalid/"),
      `No external network: ${request.url}`,
    )
    calls.push(request.url)
    return new Response(
      [{ role: "assistant", content: "retained result" }, {}]
        .map(
          (delta, i) =>
            `data: ${JSON.stringify({
              id: "response",
              object: "chat.completion.chunk",
              created: 1,
              model: "m",
              choices: [{ index: 0, delta, finish_reason: i === 1 ? "stop" : null }],
            })}\n\n`,
        )
        .join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    )
  },
  { preconnect() {} },
)

let context: Plugin.Context | undefined
const routes: unknown[] = []
const plugin = {
  id: "route-recovery-native-test",
  effect: (ctx: Plugin.Context) =>
    Effect.gen(function* () {
      context = ctx
      yield* ctx.session.hook("context", (input) =>
        Effect.sync(() => {
          routes.push(input.model)
        }),
      )
    }),
}
const scope = Effect.runSync(Scope.make())
const embedded = await Effect.runPromise(
  EmbeddedHost.create({
    plugins: [plugin as never],
    database: { path: join(root, "native.sqlite") },
    models: { fetch: false },
    fs: { filewatcher: false },
    config: {
      directory: join(root, "config"),
      project: false,
      content: JSON.stringify({
        model: "before/m",
        agents: { auditor: { model: "before/m" } },
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
        providers: Object.fromEntries(
          ["before", "after"].map((id) => [
            id,
            {
              package: "aisdk:@ai-sdk/openai-compatible",
              settings: { baseURL: `https://model-change.invalid/${id}/v1`, apiKey: "test" },
              models: { m: { variants: { max: {}, high: {} } } },
            },
          ]),
        ),
      }),
    },
  } as never).pipe(Effect.provideService(Scope.Scope, scope)),
)
const client = OpenCode.make({
  baseUrl: "http://embedded.local",
  fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
    embedded.fetch(input instanceof Request ? input : new Request(input, init))) as typeof fetch,
})
const repository = new TaskRepository(join(root, "tasks.sqlite"), project)
try {
  const location = { directory: project }
  const info = await client.location.get({ location })
  assert.ok(context)
  const host = nativeHost(context, repository, {
    discover: async () => ({ url: "http://embedded.local", token: "unused" }) as never,
    make: () => client as unknown as NativeInboxClient,
    processID: () => process.pid,
  })
  const from = { providerID: "before", id: "m", variant: "max" }
  const to = { providerID: "after", id: "m", variant: "high" }
  const ownerID = crypto.randomUUID()
  const session = await client.session.create({
    location,
    agent: "auditor",
    model: from,
    metadata: { lazersAttemptID: ownerID },
  })
  await client.session.prompt({
    sessionID: session.id,
    text: "First generation",
  })
  await client.experimental.session.wait({ sessionID: session.id })
  const before = await host.session(session.id, { messages: true })
  assert.ok(before?.turn?.inputID)
  const binding = {
    sessionID: session.id,
    projectID: info.project.id,
    directory: project,
    owner: { kind: "attempt" as const, id: ownerID },
    inputID: before.turn.inputID,
    from,
    to,
    confirm: async () => {},
  }
  await assert.rejects(host.switchModel!({ ...binding, owner: { kind: "attempt", id: "foreign" } }))
  await assert.rejects(host.switchModel!({ ...binding, from: to }))
  await host.switchModel!(binding)
  const after = await host.session(session.id, { messages: true })
  assert.deepEqual(after?.model, to)
  assert.equal(after?.turn?.inputID, before.turn.inputID)
  assert.equal(calls.length, 1, "switchModel must not infer")
  await client.session.prompt({
    sessionID: session.id,
    text: "Second generation",
  })
  await client.experimental.session.wait({ sessionID: session.id })
  assert.deepEqual(routes, [from, to])
  assert.equal(calls.length, 2)
  assert.ok(calls[0]!.includes("/before/"))
  assert.ok(calls[1]!.includes("/after/"))
  console.log(
    "PASS native same-session provider/effort switch; foreign/mismatch refused; generation routes retained",
  )
} finally {
  repository.close()
  await Effect.runPromise(Scope.close(scope, Exit.void))
}
