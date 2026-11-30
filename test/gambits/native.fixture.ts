/** Public pinned SDK, isolated storage, scripted transport: no listener or paid inference. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Exit, Scope, Schema } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import type { HostMessageClient } from "../../src/core/host-messages.ts"
import { createGambitHost } from "../../src/gambits/host.ts"
import { registerGambitBuilder } from "../../src/gambits/register.ts"
import type { NativeInboxClient } from "../../src/runner/native.ts"

const root = mkdtempSync(join(tmpdir(), "gambit-native-"))
for (const path of ["work", "config", "data", "cache"]) mkdirSync(join(root, path))
process.env.XDG_DATA_HOME = join(root, "data")
process.env.XDG_CACHE_HOME = join(root, "cache")
let calls = 0
let parentReports = 0
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    assert.ok(request.url.startsWith("https://provider.example/"), request.url)
    const body = await request.text()
    if (body.includes("You research the packages and APIs")) calls++
    else if (body.includes("<background-result")) parentReports++
    else throw new Error("Unexpected model request")
    return new Response(
      [{ role: "assistant", content: '{"selections":[],"candidates":[]}' }, {}]
        .map(
          (delta, index) =>
            `data: ${JSON.stringify({ id: "probe", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: index ? "stop" : null }] })}\n\n`,
        )
        .join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    )
  },
  { preconnect() {} },
)
const { OpenCode } = await import("@opencode/sdk/effect")
const scope = Effect.runSync(Scope.make())
const directory = join(root, "work")
let ctx: Plugin.Context | undefined
const route = { providerID: "custom", id: "m" }
try {
  const sdk = await Effect.runPromise(
    OpenCode.create({
      database: { path: join(root, "native.sqlite") },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: {
        directory: join(root, "config"),
        project: false,
        content: JSON.stringify({
          providers: {
            custom: {
              package: "aisdk:@ai-sdk/openai-compatible",
              settings: { baseURL: "https://provider.example/v1", apiKey: "fixture" },
              models: { m: {} },
            },
          },
        }),
      },
      plugins: [
        {
          id: "gambit-native-probe",
          effect: (context) =>
            Effect.gen(function* () {
              ctx = context
              yield* registerGambitBuilder(context, () => ({
                scope: "project",
                revision: 1,
                route,
              }))
            }),
        },
      ],
    }).pipe(Effect.provideService(Scope.Scope, scope)),
  )
  await Effect.runPromise(sdk.location.get({ location: { directory } }))
  for (let attempt = 0; !ctx && attempt < 500; attempt++) await Bun.sleep(10)
  assert.ok(ctx)
  // The public Effect SDK decodes branded schemas; the product's client reads encoded DTOs.
  const messages: HostMessageClient = {
    message: {
      list: async (input) => {
        const page = await Effect.runPromise(sdk.message.list(input as never))
        return {
          ...page,
          data: page.data.map((message) => Schema.encodeSync(SessionMessage.Info)(message)),
        } as Awaited<ReturnType<HostMessageClient["message"]["list"]>>
      },
    },
  }
  const native = {
    message: messages.message,
    session: {
      active: () => Effect.runPromise(sdk.session.active()),
      get: async (input: { sessionID: string }) =>
        Schema.encodeSync(Session.Info)(await Effect.runPromise(sdk.session.get(input as never))),
      inbox: {
        list: (input: { sessionID: string }) =>
          Effect.runPromise(sdk.session.inbox.list(input as never)),
        cancel: (input: { sessionID: string; inboxID: string }) =>
          Effect.runPromise(sdk.session.inbox.cancel(input as never)),
      },
      list: async (input: Parameters<NativeInboxClient["session"]["list"]>[0]) => {
        const page = await Effect.runPromise(sdk.session.list(input as never))
        return {
          ...page,
          data: page.data.map((session) => Schema.encodeSync(Session.Info)(session)),
        }
      },
    },
    experimental: {
      job: {
        list: (input: { sessionID: string }) =>
          Effect.runPromise(sdk.experimental.job.list(input as never)),
      },
    },
  } as unknown as NativeInboxClient
  const host = createGambitHost(ctx, messages, { connected: (operation) => operation(native) })
  const parent = await Effect.runPromise(
    sdk.session.create({
      location: { directory: AbsolutePath.make(directory) },
      agent: Agent.ID.make("general"),
      model: { providerID: Provider.ID.make(route.providerID), id: Model.ID.make(route.id) },
    }),
  )
  const id = `ses_${crypto.randomUUID()}`
  const messageID = `msg_${crypto.randomUUID().replaceAll("-", "")}`
  await host.create({
    id,
    parentSessionID: parent.id,
    projectID: parent.projectID,
    directory,
    route,
    title: "Gambit probe",
    runID: "probe",
  })
  await host.prompt({ sessionID: id, messageID, text: "Return the empty result." })
  await Effect.runPromise(sdk.experimental.session.wait({ sessionID: Session.ID.make(id) }))
  assert.equal((await host.observe(id, messageID)).found, true)
  assert.equal(
    ((await host.observe(id, messageID)) as { inputState?: string }).inputState,
    "settled",
  )
  // Replaying the same input reconciles native admission, including its inbox, not another turn.
  await host.prompt({ sessionID: id, messageID, text: "Return the empty result." })
  await Effect.runPromise(sdk.experimental.session.wait({ sessionID: Session.ID.make(id) }))
  assert.equal(calls, 1)
  assert.equal(await host.hasPrompt(id, messageID), true)
  assert.equal((await host.reply(id))?.text, '{"selections":[],"candidates":[]}')
  const queuedID = `msg_${crypto.randomUUID().replaceAll("-", "")}`
  await Effect.runPromise(
    ctx.session.prompt({
      sessionID: Session.ID.make(id),
      id: SessionMessage.ID.make(queuedID),
      text: "MUST-NOT-RUN",
      resume: false,
    }),
  )
  assert.equal(
    ((await host.observe(id, queuedID)) as { inputState?: string }).inputState,
    "pending",
  )
  assert.equal(await host.stop(id, queuedID), true)
  assert.equal((await native.session.inbox.list({ sessionID: id })).length, 0)
  assert.equal(calls, 1)
  console.log(
    JSON.stringify({ nativePrompt: true, nativeReply: true, scriptedCalls: calls, parentReports }),
  )
} finally {
  await Effect.runPromise(Scope.close(scope, Exit.void))
  rmSync(root, { recursive: true, force: true })
}
