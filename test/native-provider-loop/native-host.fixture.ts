import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { $ } from "bun"
import { APICallError } from "@ai-sdk/provider"
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3GenerateResult,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import type { OpenCode, Session } from "@opencode/sdk/effect"

type SessionRequestKind = import("@opencode/plugin/effect/session").SessionRequestKind
type Plugin = import("@opencode/plugin/effect").Plugin.Plugin

export const SCRIPTED_PROVIDER = "lazers-native-test"
export const SCRIPTED_MODEL = "fixture"
export const WRITE_TOOL = "native_loop_write_receipt"
export const RECEIPT_PATH = "native-loop-receipt.txt"
export const INDEPENDENT_RECEIPT_PATH = "native-loop-independent.txt"
const SCRIPTED_PROVIDER_KEY = "__lazersNativeProviderLoopScriptedProvider"

export type ScriptedReply =
  | { kind: "text"; text: string }
  | { kind: "tool"; name: string; input: Record<string, unknown>; id: string }
  | { kind: "failure"; message: string; retryable: boolean }

export type CapturedRequest = {
  sessionID: string
  agent: string
  kind: SessionRequestKind
  providerID: string
  modelID: string
  prompt: LanguageModelV3CallOptions["prompt"]
  tools?: LanguageModelV3CallOptions["tools"]
}

export type CapturedToolExecution = {
  tool: string
  sessionID: string
  agent: string
  messageID: string
  callID: string
  status: "completed" | "error"
  content?: string
  error?: string
}

export type CapturedRetry = {
  sessionID: string
  agent: string
  providerID: string
  modelID: string
  attempt: number
  retry: boolean
  delay: number | null
  error: string
}

export function setConfiguredScriptedProvider(provider: ScriptedProvider | undefined) {
  const shared = globalThis as typeof globalThis & {
    [SCRIPTED_PROVIDER_KEY]?: ScriptedProvider
  }
  shared[SCRIPTED_PROVIDER_KEY] = provider
}

export function getConfiguredScriptedProvider() {
  const shared = globalThis as typeof globalThis & {
    [SCRIPTED_PROVIDER_KEY]?: ScriptedProvider
  }
  return shared[SCRIPTED_PROVIDER_KEY]
}

export class ScriptedProvider {
  readonly requests: CapturedRequest[] = []
  readonly unclassifiedRequests: Array<Omit<CapturedRequest, "sessionID" | "kind" | "agent">> = []
  /** Direct decision-model calls do not have a native session request to classify. */
  readonly decisionRequests: Array<Omit<CapturedRequest, "sessionID" | "kind" | "agent">> = []
  readonly decisionQuestionNames: string[][] = []
  decisionRepliesEnabled = false
  readonly unscriptedRequests: CapturedRequest[] = []
  readonly abortedRequests: Array<Pick<CapturedRequest, "sessionID" | "agent" | "kind">> = []
  readonly modelRequests: Array<{
    sessionID: string
    agent: string
    kind: SessionRequestKind
    model: string
  }> = []
  readonly toolExecutions: CapturedToolExecution[] = []
  readonly retries: CapturedRetry[] = []
  readonly toolEffects: Array<{
    sessionID: string
    agent: string
    messageID: string
    callID: string
    directory: string
    file: string
    content: string
  }> = []
  private replies: ScriptedReply[] = []
  private responder?: (request: CapturedRequest) => ScriptedReply | Promise<ScriptedReply>
  private omitToolResultFromProviderInput = false
  private pendingRequests: Array<{
    sessionID: string
    agent: string
    kind: SessionRequestKind
  }> = []
  private pendingReplySetters = new Set<(reply: ScriptedReply) => void>()

  enqueue(...replies: ScriptedReply[]) {
    this.replies.push(...replies)
  }

  reset(replies: ScriptedReply[] = []) {
    this.requests.length = 0
    this.unclassifiedRequests.length = 0
    this.unscriptedRequests.length = 0
    this.abortedRequests.length = 0
    this.modelRequests.length = 0
    this.toolExecutions.length = 0
    this.retries.length = 0
    this.toolEffects.length = 0
    this.replies = [...replies]
    this.responder = undefined
    this.pendingRequests = []
  }

  respondWith(responder: (request: CapturedRequest) => ScriptedReply | Promise<ScriptedReply>) {
    this.responder = responder
  }

  suppressToolResultRoundtrip() {
    this.omitToolResultFromProviderInput = true
  }

  deferReply() {
    let resolve!: (reply: ScriptedReply) => void
    const promise = new Promise<ScriptedReply>((complete) => {
      resolve = complete
    })
    let pending = true
    const settle = (reply: ScriptedReply) => {
      if (!pending) return
      pending = false
      this.pendingReplySetters.delete(settle)
      resolve(reply)
    }
    this.pendingReplySetters.add(settle)
    return { promise, settle }
  }

  settlePendingReplies() {
    for (const settle of this.pendingReplySetters)
      settle({ kind: "text", text: "Test host cleanup settled the pending scripted response." })
  }

  recordModelRequest(request: {
    sessionID: string
    agent: string
    kind: SessionRequestKind
    model: string
  }) {
    this.modelRequests.push(request)
    this.pendingRequests.push({
      sessionID: request.sessionID,
      agent: request.agent,
      kind: request.kind,
    })
  }

  async take(
    input: Omit<CapturedRequest, "sessionID" | "kind" | "agent">,
    signal?: AbortSignal,
  ): Promise<ScriptedReply> {
    const modelRequest = this.pendingRequests.shift()
    if (!modelRequest) {
      this.unclassifiedRequests.push(input)
      return { kind: "text", text: "Unclassified provider request; the test must fail." }
    }
    const prompt =
      this.omitToolResultFromProviderInput &&
      modelRequest.agent === "implementor" &&
      JSON.stringify(input.prompt).includes("receipt written:")
        ? (suppressReceiptText(input.prompt) as CapturedRequest["prompt"])
        : input.prompt
    const request = { ...input, prompt, ...modelRequest }
    this.requests.push(request)
    const reply = this.replies.shift() ?? this.responder?.(request)
    if (!reply) {
      this.unscriptedRequests.push(request)
      return { kind: "text", text: "Unexpected provider request; the test must fail." }
    }
    if (!signal) return await reply
    const markAborted = () => {
      this.abortedRequests.push({
        sessionID: request.sessionID,
        agent: request.agent,
        kind: request.kind,
      })
    }
    if (signal.aborted) {
      markAborted()
      throw signal.reason ?? new DOMException("Provider request aborted", "AbortError")
    }
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        markAborted()
        reject(
          new APICallError({
            message: "Scripted native request interrupted",
            url: `https://${input.providerID}.invalid/${input.modelID}`,
            requestBodyValues: { providerID: input.providerID, modelID: input.modelID },
            statusCode: 499,
            isRetryable: false,
          }),
        )
      }
      signal.addEventListener("abort", onAbort, { once: true })
      if (signal.aborted) onAbort()
    })
    try {
      return await Promise.race([reply, aborted])
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort)
    }
  }

  model(providerID: string, modelID: string): LanguageModelV3 {
    const next = (options: LanguageModelV3CallOptions) =>
      this.take(
        {
          providerID,
          modelID,
          prompt: structuredClone(options.prompt),
          tools: structuredClone(options.tools),
        },
        options.abortSignal,
      )
    return {
      specificationVersion: "v3",
      provider: providerID,
      modelId: modelID,
      supportedUrls: {},
      doGenerate: async (options) => {
        const reply = await next(options)
        if (reply.kind === "failure")
          throw new APICallError({
            message: reply.message,
            url: `https://${providerID}.invalid/${modelID}`,
            requestBodyValues: { providerID, modelID },
            statusCode: reply.retryable ? 503 : 400,
            responseBody: reply.message,
            isRetryable: reply.retryable,
          })
        if (reply.kind === "tool")
          return generateResult(
            [
              {
                type: "tool-call",
                toolCallId: reply.id,
                toolName: reply.name,
                input: JSON.stringify(reply.input),
              },
            ],
            "tool-calls",
          )
        return generateResult([{ type: "text", text: reply.text }], "stop")
      },
      doStream: async (options) => {
        const reply = await next(options)
        if (reply.kind === "failure")
          throw new APICallError({
            message: reply.message,
            url: `https://${providerID}.invalid/${modelID}`,
            requestBodyValues: { providerID, modelID },
            statusCode: reply.retryable ? 503 : 400,
            responseBody: reply.message,
            isRetryable: reply.retryable,
          })
        const parts: LanguageModelV3StreamPart[] =
          reply.kind === "tool"
            ? [
                {
                  type: "tool-input-start",
                  id: reply.id,
                  toolName: reply.name,
                  title: reply.name,
                },
                {
                  type: "tool-input-delta",
                  id: reply.id,
                  delta: JSON.stringify(reply.input),
                },
                { type: "tool-input-end", id: reply.id },
                {
                  type: "tool-call",
                  toolCallId: reply.id,
                  toolName: reply.name,
                  input: JSON.stringify(reply.input),
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                  usage: emptyUsage(),
                },
              ]
            : [
                { type: "text-start", id: "scripted-text" },
                { type: "text-delta", id: "scripted-text", delta: reply.text },
                { type: "text-end", id: "scripted-text" },
                {
                  type: "finish",
                  finishReason: { unified: "stop", raw: "stop" },
                  usage: emptyUsage(),
                },
              ]

        return {
          stream: new ReadableStream<LanguageModelV3StreamPart>({
            start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] })
              for (const part of parts) controller.enqueue(part)
              controller.close()
            },
          }),
        }
      },
    }
  }
}

function suppressReceiptText(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(suppressReceiptText)
  if (typeof value === "string")
    return value.startsWith("receipt written:") ? "[scripted tool result suppressed]" : value
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, suppressReceiptText(item)]),
  )
}

function emptyUsage(): LanguageModelV3GenerateResult["usage"] {
  return {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  }
}

function generateResult(
  content: LanguageModelV3GenerateResult["content"],
  unified: LanguageModelV3GenerateResult["finishReason"]["unified"],
): LanguageModelV3GenerateResult {
  return {
    content,
    finishReason: { unified, raw: unified },
    usage: emptyUsage(),
    warnings: [],
  }
}

function withPluginOptions(plugin: Plugin, options: Record<string, unknown>): Plugin {
  return {
    id: plugin.id,
    effect: (ctx) => plugin.effect({ ...ctx, options: { ...ctx.options, ...options } }),
  }
}

export function createScriptedPlugin(
  provider: ScriptedProvider,
  Effect: typeof import("effect").Effect,
  z: typeof import("zod").z,
  Tool: typeof import("@opencode/sdk/effect").Tool,
): Plugin {
  return {
    id: "native-provider-loop-script",
    effect: (ctx) =>
      Effect.gen(function* () {
        yield* ctx.session.hook("model.request", (event) =>
          Effect.sync(() =>
            provider.recordModelRequest({
              sessionID: String(event.sessionID),
              agent: String(event.agent),
              kind: event.kind,
              model: String(event.model),
            }),
          ),
        )
        yield* ctx.session.hook("retry", (event) =>
          Effect.sync(() => {
            if (event.decision.retry) event.decision.delay = 0
            const failure = event.error as { message?: unknown }
            provider.retries.push({
              sessionID: String(event.sessionID),
              agent: String(event.agent),
              providerID: String(event.model.providerID),
              modelID: String(event.model.id),
              attempt: event.attempt,
              retry: event.decision.retry,
              delay: event.decision.retry ? event.decision.delay : null,
              error:
                typeof failure.message === "string" ? failure.message : JSON.stringify(event.error),
            })
          }),
        )
        yield* ctx.tool.hook("execute.after", (event) =>
          Effect.sync(() => {
            provider.toolExecutions.push({
              tool: event.tool,
              sessionID: String(event.sessionID),
              agent: String(event.agent),
              messageID: String(event.messageID),
              callID: String(event.id),
              status: event.status,
              ...(event.status === "completed"
                ? {
                    content:
                      typeof event.result.content === "string"
                        ? event.result.content
                        : JSON.stringify(event.result.content ?? []),
                  }
                : { error: String(event.error) }),
            })
          }),
        )
        yield* ctx.aisdk.hook(
          "sdk",
          (event) =>
            Effect.sync(() => {
              event.sdk = {}
            }),
          { providerID: SCRIPTED_PROVIDER },
        )
        yield* ctx.aisdk.hook(
          "language",
          (event) =>
            Effect.sync(() => {
              event.language = provider.model(SCRIPTED_PROVIDER, String(event.model.id))
            }),
          { providerID: SCRIPTED_PROVIDER },
        )
        yield* ctx.tool.transform((editor) => {
          editor.add({
            name: WRITE_TOOL,
            description: "Write the requested receipt in this native session's workspace.",
            input: z.strictObject({
              content: z.string().min(1),
              file: z.enum([RECEIPT_PATH, INDEPENDENT_RECEIPT_PATH]).optional(),
            }),
            execute: (input, context) =>
              Effect.gen(function* () {
                const session = yield* ctx.session.get({ sessionID: context.sessionID })
                const directory = session.location.directory
                const file = join(directory, input.file ?? RECEIPT_PATH)
                yield* Effect.tryPromise({
                  try: async () => {
                    await mkdir(dirname(file), { recursive: true })
                    await writeFile(file, input.content, "utf8")
                  },
                  catch: (cause) =>
                    new Tool.Error({
                      message: cause instanceof Error ? cause.message : String(cause),
                    }),
                })
                provider.toolEffects.push({
                  sessionID: String(context.sessionID),
                  agent: String(context.agent),
                  messageID: String(context.messageID),
                  callID: String(context.id),
                  directory,
                  file,
                  content: input.content,
                })
                return {
                  content: `receipt written: ${input.content}`,
                }
              }).pipe(
                Effect.catch((cause) =>
                  Effect.fail(
                    new Tool.Error({
                      message: cause instanceof Error ? cause.message : String(cause),
                    }),
                  ),
                ),
              ),
          })
        })
      }),
  }
}

function configContent() {
  return JSON.stringify({
    default_agent: "build",
    model: `${SCRIPTED_PROVIDER}/${SCRIPTED_MODEL}`,
    providers: {
      [SCRIPTED_PROVIDER]: {
        name: "LAZERS scripted provider",
        package: "aisdk:native-provider-loop/scripted",
        models: {
          [SCRIPTED_MODEL]: {
            name: "Scripted test model",
            limit: { context: 1_000_000, output: 32_000 },
            capabilities: { tools: true, input: ["text"], output: ["text"] },
          },
        },
      },
    },
    agents: {
      build: { model: `${SCRIPTED_PROVIDER}/${SCRIPTED_MODEL}` },
      implementor: { model: `${SCRIPTED_PROVIDER}/${SCRIPTED_MODEL}` },
      auditor: { model: `${SCRIPTED_PROVIDER}/${SCRIPTED_MODEL}` },
    },
    permissions: [{ action: "*", resource: "*", effect: "allow" }],
    policies: [{ action: "provider.use", resource: "*", effect: "allow" }],
    snapshots: false,
    watcher: { ignore: ["**/*"] },
    lsp: false,
  })
}

export async function withNativeProviderHost<A>(
  run: (host: OpenCode.Interface, fixture: NativeFixture) => Promise<A>,
) {
  const root = await mkdtemp(join(tmpdir(), "lazers-native-provider-loop-project-"))
  const state = await mkdtemp(join(tmpdir(), "lazers-native-provider-loop-state-"))
  const configDirectory = join(state, "config")
  const dataDirectory = join(state, "lazers")
  const databasePath = join(state, "opencode.sqlite")
  await mkdir(configDirectory, { recursive: true })
  await writeFile(join(root, "seed.txt"), "baseline\n")
  await $`git -C ${root} init --initial-branch=main`.quiet()

  const provider = new ScriptedProvider()
  const isolatedEnvironment = {
    XDG_CONFIG_HOME: join(state, "xdg-config"),
    XDG_DATA_HOME: join(state, "xdg-data"),
    XDG_STATE_HOME: join(state, "xdg-state"),
  }
  const previousEnvironment = Object.fromEntries(
    Object.keys(isolatedEnvironment).map((key) => [key, process.env[key]]),
  ) as Record<keyof typeof isolatedEnvironment, string | undefined>
  Object.assign(process.env, isolatedEnvironment)
  const [{ OpenCode: OpenCodeSDK, Tool }, { Effect }, { z }, { default: Lazers }] =
    await Promise.all([
      import("@opencode/sdk/effect"),
      import("effect"),
      import("zod"),
      import("../../src/index.ts"),
    ])
  const fixture: NativeFixture = {
    root: resolve(root),
    state: resolve(state),
    dataDirectory: resolve(dataDirectory),
    databasePath: resolve(databasePath),
    provider,
  }
  const lazers = withPluginOptions(Lazers, { dataDirectory: fixture.dataDirectory })
  const program = Effect.scoped(
    Effect.gen(function* () {
      const host = yield* OpenCodeSDK.create({
        app: { version: "2.4.2" },
        database: { path: fixture.databasePath },
        config: {
          directory: resolve(configDirectory),
          project: false,
          claude: false,
          content: configContent(),
        },
        instructions: { claude: false },
        plugins: [lazers, createScriptedPlugin(provider, Effect, z, Tool)],
        fetch: (async () => {
          throw new Error("External network is disabled in native-provider-loop tests")
        }) as unknown as typeof fetch,
      })
      return yield* Effect.promise(() => run(host, fixture))
    }),
  )

  try {
    return await Effect.runPromise(program)
  } finally {
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(state, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
}

export type NativeFixture = {
  root: string
  state: string
  dataDirectory: string
  databasePath: string
  provider: ScriptedProvider
}

export async function createSession(host: OpenCode.Interface, directory: string) {
  const [{ AbsolutePath, Agent, Location, Model }, { Effect }] = await Promise.all([
    import("@opencode/sdk/effect"),
    import("effect"),
  ])
  return Effect.runPromise(
    host.sessions.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(directory) }),
      agent: Agent.ID.make("build"),
      model: Model.Ref.parse(`${SCRIPTED_PROVIDER}/${SCRIPTED_MODEL}`),
    }),
  )
}

export async function promptAndWait(host: OpenCode.Interface, sessionID: Session.ID, text: string) {
  const { Effect } = await import("effect")
  await Effect.runPromise(host.sessions.prompt({ sessionID, text }))
  await Effect.runPromise(host.experimental.session.wait({ sessionID }))
}

export async function sessionMessages(host: OpenCode.Interface, sessionID: Session.ID) {
  const { Effect } = await import("effect")
  return Effect.runPromise(host.message.list({ sessionID, limit: 100 }))
}
