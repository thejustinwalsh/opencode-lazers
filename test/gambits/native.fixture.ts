/** Public pinned SDK, isolated storage, scripted transport: no listener or paid inference. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
import { nativeHost } from "../../src/runner/native.ts"
import { TaskRepository } from "../../src/storage.ts"
import { RunnerStore } from "../../src/runner/store.ts"
import { DelegatedAgentCapacity } from "../../src/runner/delegated-agent-capacity.ts"
import { ProjectIndex } from "../../src/context/index.ts"
import { nativeContextPermission } from "../../src/context/tools.ts"
import { GambitService } from "../../src/gambits/service.ts"
import { registerProject } from "../../src/project-key.ts"
import { writeProjectAgentSupplement } from "../../src/projects/agent-instructions/store.ts"
import { registerProjectAgentInstructionDelivery } from "../../src/projects/agent-instructions/delivery.ts"
import {
  ensureTranscriptMetaSchema,
  writeTranscriptPage,
  UNREAD_TRANSCRIPT,
} from "../../src/transcript-meta/schema.ts"
import { nativeHostSessionSource } from "../../src/host-sessions/native.ts"
import { writeHostSession } from "../../src/host-sessions/state.ts"
import { readOwnedOperation } from "../../src/managed-usage/owned-operation.ts"
import { valueOwnedOperation } from "../../src/models/operation-valuation.ts"
import { quoteIndex } from "./evaluation/prices.fixture.ts"
import { hostPage } from "../../src/core/host-page.ts"
import { outcomeBinding, type OutcomeOwnership } from "../../src/runner/inbox.ts"

const root = mkdtempSync(join(tmpdir(), "gambit-native-"))
for (const path of ["work", "config", "data", "cache"]) mkdirSync(join(root, path))
process.env.XDG_DATA_HOME = join(root, "data")
process.env.XDG_CACHE_HOME = join(root, "cache")
let calls = 0
let parentReports = 0
let reviewCalls = 0
let nativeSourceReplies = 0
const researchPath = join(root, "work", "probe.txt")
writeFileSync(researchPath, "NATIVE-RESEARCH-SOURCE")
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    assert.ok(request.url.startsWith("https://provider.example/"), request.url)
    const body = await request.text()
    const builder = body.includes("You research the packages and APIs")
    if (builder && body.includes("Observed package inventory"))
      assert.ok(body.includes("PINNED-BUILDER-SUPPLEMENT"))
    const sourceRead = (
      JSON.parse(body) as { messages: { role: string; content?: unknown }[] }
    ).messages.some(
      (message) =>
        message.role === "tool" &&
        JSON.stringify(message.content).includes("NATIVE-RESEARCH-SOURCE"),
    )
    if (builder) {
      calls++
      if (sourceRead) nativeSourceReplies++
    } else if (body.includes("LAZERS-OWNED-REVIEW-PROBE")) reviewCalls++
    else if (body.includes("<background-result")) parentReports++
    else throw new Error("Unexpected model request")
    const tools = builder && !sourceRead
    const delta = tools
      ? {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call_read",
              type: "function",
              function: { name: "read", arguments: JSON.stringify({ path: researchPath }) },
            },
          ],
        }
      : { role: "assistant", content: '{"selections":[],"candidates":[]}' }
    return new Response(
      [delta, {}]
        .map(
          (delta, index) =>
            `data: ${JSON.stringify({
              id: "probe",
              object: "chat.completion.chunk",
              created: 1,
              model: "m",
              choices: [
                { index: 0, delta, finish_reason: index ? (tools ? "tool_calls" : "stop") : null },
              ],
              ...(index
                ? {
                    usage: {
                      prompt_tokens: 10,
                      completion_tokens: 2,
                      prompt_tokens_details: { cached_tokens: 0 },
                      completion_tokens_details: { reasoning_tokens: 0 },
                    },
                  }
                : {}),
            })}\n\n`,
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
let repository: TaskRepository | undefined
let index: ProjectIndex | undefined
const route = { providerID: "custom", id: "m", variant: "high" }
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
              yield* context.agent.transform((editor) =>
                editor.update(Agent.ID.make("architect"), (agent) => {
                  agent.name = Agent.Name.make("Architect")
                  agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
                }),
              )
              yield* context.agent.transform((editor) =>
                editor.update(Agent.ID.make("auditor"), (agent) => {
                  agent.name = Agent.Name.make("Auditor")
                  agent.mode = "subagent"
                }),
              )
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
      agent: Agent.ID.make("architect"),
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
  assert.equal(
    (await Effect.runPromise(ctx.session.get({ sessionID: Session.ID.make(id) }))).model?.variant,
    "high",
  )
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
  assert.equal(calls, 2)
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
  assert.equal(calls, 2)
  await Effect.runPromise(
    sdk.session.synthetic({
      sessionID: Session.ID.make(id),
      text: "Resume the native turn.",
      metadata: { notice: "restart" },
    }),
  )
  await Effect.runPromise(sdk.experimental.session.wait({ sessionID: Session.ID.make(id) }))
  assert.equal(
    ((await host.observe(id, messageID)) as { inputState?: string }).inputState,
    "settled",
  )
  assert.equal(calls, 3)
  // The production coordinator, index permission, SQLite and shared capacity, not a fake host.
  mkdirSync(join(directory, "src"))
  writeFileSync(join(directory, "src", "main.js"), 'import { createSignal } from "solid-js"\n')
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({ dependencies: { "solid-js": "^1.9.0" } }),
  )
  writeFileSync(
    join(directory, "bun.lock"),
    JSON.stringify({
      workspaces: { "": { dependencies: { "solid-js": "^1.9.0" } } },
      packages: { "solid-js": ["solid-js@1.9.18", "", {}] },
    }),
  )
  repository = new TaskRepository(join(root, "tasks.sqlite"), directory)
  new RunnerStore(repository)
  const registered = await registerProject(repository, {
    directory,
    opencodeProjectID: String(parent.projectID),
  })
  writeProjectAgentSupplement(repository, {
    projectKey: registered.key,
    agentID: "gambit-builder",
    expectedRevision: 0,
    instructions: "PINNED-BUILDER-SUPPLEMENT",
  })
  await Effect.runPromise(
    registerProjectAgentInstructionDelivery(ctx, repository, String(parent.projectID)).pipe(
      Effect.provideService(Scope.Scope, scope),
    ),
  )
  const capacity = new DelegatedAgentCapacity(repository, "probe")
  index = new ProjectIndex(
    directory,
    join(root, "context"),
    repository,
    nativeContextPermission(ctx),
  )
  const deps = {
    repository,
    capacity,
    host,
    projectID: String(parent.projectID),
    projectKey: Promise.resolve("probe"),
    projectDirectory: directory,
    indexFor: () => index!,
    configuredRoute: async () => route,
    wake: () => {},
  }
  const service = new GambitService(deps)
  const initialized = await service.initialize({ sessionID: String(parent.id) })
  assert.ok(initialized.ok, JSON.stringify(initialized))
  const run = service.store.openRun("probe")!
  assert.equal(service.store.inventory(run.inventoryID)?.inventory.packages[0]?.version, "1.9.18")
  const prompt = host.prompt.bind(host)
  host.prompt = async (input) => {
    await prompt(input)
    throw new Error("Lost acknowledgement after native admission")
  }
  await service.tick()
  assert.equal(service.store.openRun("probe")?.id, run.id)
  assert.ok(await capacity.nativeExecution(run.sessionID))
  await Effect.runPromise(
    sdk.experimental.session.wait({ sessionID: Session.ID.make(run.sessionID) }),
  )
  host.prompt = prompt
  const restarted = new GambitService(deps)
  await restarted.tick()
  assert.equal(
    restarted.store.latestRun("probe")?.state,
    "completed",
    JSON.stringify({
      run: restarted.store.latestRun("probe"),
      inventoryDirectory: service.store.inventory(run.inventoryID)?.workspaceDirectory,
      observation: await host.observe(run.sessionID, run.messageID),
    }),
  )
  assert.equal(await capacity.nativeExecution(run.sessionID), undefined)
  assert.equal(calls, 5)
  // Real SDK records pass through the existing metadata and Models owners, not
  // fake runner attempts or live-session reassociation.
  ensureTranscriptMetaSchema(repository)
  const record = await nativeHostSessionSource(ctx, { session: async () => null }).get(
    run.sessionID,
  )
  repository.atomic((db) =>
    writeHostSession(db, directory, String(parent.projectID), run.sessionID, record),
  )
  let transcript = UNREAD_TRANSCRIPT
  let cursor: string | undefined
  for (;;) {
    const page = await messages.message.list({
      sessionID: run.sessionID as never,
      limit: 50,
      ...hostPage("asc", cursor),
    })
    transcript = repository.atomic((db) =>
      writeTranscriptPage(
        db,
        directory,
        run.sessionID,
        transcript,
        page.data,
        page.cursor.next ?? undefined,
      ),
    )
    if (!page.cursor.next) break
    cursor = page.cursor.next
  }
  const measured = repository.read((db) =>
    readOwnedOperation(db, directory, {
      id: `builder:${run.id}`,
      sessionID: run.sessionID,
      inputID: run.messageID,
      directory: service.store.inventory(run.inventoryID)!.workspaceDirectory,
      creationConfirmed: true,
      settled: true,
      route: { providerID: route.providerID, modelID: route.id, variant: route.variant },
    }),
  )
  assert.deepEqual(measured.issues, [])
  const prices = quoteIndex()
  prices.pins = [
    {
      ...prices.pins[0]!,
      route: {
        providerID: route.providerID,
        modelID: route.id,
        variant: route.variant,
      },
    },
  ]
  const valuation = await valueOwnedOperation(
    measured,
    async () => ({ index: prices, freshness: "current" }),
    new AbortController().signal,
  )
  assert.equal(valuation.money, 24)
  assert.notEqual(valuation.effort, null)
  await restarted.initialize({ sessionID: String(parent.id) })
  const unprompted = restarted.store.openRun("probe")!
  const create = host.create.bind(host)
  host.create = async (input) => {
    const result = await create(input)
    void restarted.dispose()
    return result
  }
  await restarted.tick()
  assert.equal(restarted.store.openRun("probe")?.state, "creating")
  assert.equal(await host.hasPrompt(unprompted.sessionID, unprompted.messageID), false)
  host.create = create
  const replacement = new GambitService(deps)
  await replacement.tick()
  await Effect.runPromise(
    sdk.experimental.session.wait({ sessionID: Session.ID.make(unprompted.sessionID) }),
  )
  await replacement.tick()
  assert.equal(replacement.store.latestRun("probe")?.state, "completed")
  assert.equal(calls, 7)
  await Effect.runPromise(sdk.experimental.session.wait({ sessionID: parent.id }))
  const noticeID = SessionMessage.ID.make(`msg_${crypto.randomUUID().replaceAll("-", "")}`)
  const notice: OutcomeOwnership = {
    lazersKind: "runner-outcome",
    lazersProjectID: String(parent.projectID),
    lazersProjectDirectory: directory,
    lazersPlanID: "probe-plan",
    lazersOutboxID: "probe-outbox",
    lazersMessageID: String(noticeID),
    lazersSessionID: String(parent.id),
    lazersStatus: "task-accepted",
    lazersVersion: 1,
  }
  await Effect.runPromise(
    sdk.session.synthetic({
      sessionID: parent.id,
      id: noticeID,
      text: "Recorded task outcome.",
      metadata: notice,
      resume: true,
      delivery: "queue",
    }),
  )
  await Effect.runPromise(sdk.experimental.session.wait({ sessionID: parent.id }))
  const parentRecord = await nativeHostSessionSource(ctx, { session: async () => null }).get(
    String(parent.id),
  )
  repository.atomic((db) =>
    writeHostSession(db, directory, String(parent.projectID), String(parent.id), parentRecord),
  )
  let parentTranscript = UNREAD_TRANSCRIPT
  let parentCursor: string | undefined
  for (;;) {
    const page = await messages.message.list({
      sessionID: parent.id as never,
      limit: 50,
      ...hostPage("asc", parentCursor),
    })
    parentTranscript = repository.atomic((db) =>
      writeTranscriptPage(
        db,
        directory,
        String(parent.id),
        parentTranscript,
        page.data,
        page.cursor.next ?? undefined,
      ),
    )
    if (!page.cursor.next) break
    parentCursor = page.cursor.next
  }
  const parentRead = repository.read((db) =>
    readOwnedOperation(db, directory, {
      id: "owned-reports",
      sessionID: String(parent.id),
      inputID: "",
      directory,
      creationConfirmed: false,
      settled: true,
      route: null,
      reportChildren: [id, run.sessionID, unprompted.sessionID],
      reportOutcomes: [outcomeBinding(String(noticeID), notice)!],
    }),
  )
  assert.deepEqual(parentRead.issues, [])
  const parentPrices = quoteIndex()
  // Test quotes must match each exact observed parent route, including its
  // native effort identity; never substitute the Builder's configured variant.
  const reportRoutes = new Map(
    parentRead.messages
      .filter((message) => message.type === "assistant")
      .map((message) => [JSON.stringify(message.route), message.route!]),
  )
  parentPrices.pins = [...reportRoutes.values()].map((observed) => ({
    ...parentPrices.pins[0]!,
    route: observed,
  }))
  const parentValuation = await valueOwnedOperation(
    parentRead,
    async () => ({ index: parentPrices, freshness: "current" }),
    new AbortController().signal,
  )
  assert.equal(parentValuation.money, parentReports * 12)
  assert.ok(parentReports > 0)
  assert.ok(nativeSourceReplies >= 3)
  // Inject a rejected creation at the effect boundary. Absence/input ownership
  // and admission release are read through the actual pinned native SDK.
  await replacement.initialize({ sessionID: String(parent.id) })
  const rejected = replacement.store.openRun("probe")!
  host.create = async () => {
    throw new Error("Injected creation rejection")
  }
  await replacement.tick()
  assert.equal((await host.observe(rejected.sessionID, rejected.messageID)).found, false)
  assert.equal(replacement.store.run(rejected.id)?.state, "failed")
  assert.equal(await capacity.nativeExecution(rejected.sessionID), undefined)
  assert.equal(
    repository.read(
      (db) =>
        db
          .query<{ state: string }, [string]>(
            "SELECT state FROM delegated_agent_admissions WHERE id=?",
          )
          .get(replacement.store.run(rejected.id)!.capacityRequestID!)?.state,
    ),
    "released",
  )
  assert.equal(calls, 7)
  host.create = create
  const reviewID = crypto.randomUUID()
  const reviewer = `ses_${crypto.randomUUID()}`
  const reviewInput = `msg_${crypto.randomUUID().replaceAll("-", "")}`
  const runnerHost = nativeHost(ctx, repository)
  await runnerHost.createIntegrationReview!({
    id: reviewer,
    parentID: String(parent.id),
    model: route,
    directory,
    title: "Exact review input probe",
    reviewID,
  })
  const reviewPrompt = {
    sessionID: reviewer,
    id: reviewInput,
    reviewID,
    directory,
    model: route,
    text: "LAZERS-OWNED-REVIEW-PROBE: Return the empty result.",
  }
  await assert.rejects(
    runnerHost.promptIntegrationReview!({ ...reviewPrompt, reviewID: "wrong-owner" }),
  )
  await runnerHost.promptIntegrationReview!(reviewPrompt)
  await Effect.runPromise(sdk.experimental.session.wait({ sessionID: Session.ID.make(reviewer) }))
  const reviewNative = await nativeHostSessionSource(ctx, { session: async () => null }).get(
    reviewer,
  )
  const reviewMessages = await messages.message.list({
    sessionID: reviewer as never,
    limit: 50,
    ...hostPage("asc"),
  })
  repository.atomic((db) => {
    writeHostSession(db, directory, String(parent.projectID), reviewer, reviewNative)
    writeTranscriptPage(db, directory, reviewer, UNREAD_TRANSCRIPT, reviewMessages.data, undefined)
  })
  const reviewRead = repository.read((db) =>
    readOwnedOperation(db, directory, {
      id: reviewID,
      sessionID: reviewer,
      inputID: reviewInput,
      directory,
      creationConfirmed: true,
      settled: true,
      route: null,
      integrationReview: {
        id: reviewID,
        inputs: [
          {
            id: reviewInput,
            route: {
              providerID: route.providerID,
              modelID: route.id,
              variant: route.variant,
            },
          },
        ],
      },
    }),
  )
  assert.deepEqual(reviewRead.issues, [])
  assert.equal(reviewCalls, 1)
  await Effect.runPromise(sdk.experimental.session.wait({ sessionID: parent.id }))
  const delivered = await messages.message.list({
    sessionID: parent.id as never,
    limit: 50,
    ...hostPage("desc"),
  })
  assert.ok(
    delivered.data.some(
      (message) =>
        message.type === "synthetic" &&
        message.metadata?.source === "subagent" &&
        message.metadata?.childID === reviewer,
    ),
  )
  await replacement.dispose()
  await service.dispose()
  console.log(
    JSON.stringify({
      nativePrompt: true,
      nativeReply: true,
      nativeInitialization: true,
      lostAcknowledgementRecovered: true,
      scriptedCalls: calls,
      unpromptedCreationResumed: true,
      nativeSourceTool: true,
      nativeSupplement: true,
      nativeExactVariant: true,
      rejectedCreationReleased: true,
      nativeOperationAccounting: true,
      nativeReportAccounting: true,
      nativeOutcomeAccounting: true,
      nativeReviewAccounting: true,
      totalScriptedRequests: calls + parentReports + reviewCalls,
      parentReports,
    }),
  )
} finally {
  await Effect.runPromise(Scope.close(scope, Exit.void))
  index?.close()
  repository?.close()
  rmSync(root, { recursive: true, force: true })
}
