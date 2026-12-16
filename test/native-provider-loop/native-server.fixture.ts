import { existsSync, realpathSync } from "node:fs"
import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { $ } from "bun"
import type { OpenCodeClient } from "@opencode/client/promise"
import { ScriptedProvider, setConfiguredScriptedProvider } from "./native-host.fixture.ts"
import { waitFor } from "./native-scheduler-support.ts"

const NATIVE_ENDPOINT = "http://native-provider-loop.lazers.invalid"

export type NativeServerFixture = {
  version: string
  root: string
  state: string
  dataDirectory: string
  databasePath: string
  endpoint: string
  provider: ScriptedProvider
  requests: Array<{ method: string; path: string }>
}

export type NativeServerLifecycle = {
  restart(): Promise<void>
}

type NativeServerOptions = {
  worktreeCopyOnWrite?: boolean | { caches: string[] }
  leadingPlugin?: string
  /** Load the bundled plugin so companion files such as setup-mcp.js resolve beside it. */
  compiledPlugin?: boolean
  setupMcpApp?: boolean
  decisionProbability?: (name: string) => number
  setup?: (root: string, configDirectory: string) => Promise<void>
  remoteURL?: string
}

export async function withNativeServer<A>(
  run: (
    client: OpenCodeClient,
    fixture: NativeServerFixture,
    lifecycle: NativeServerLifecycle,
  ) => Promise<A>,
  beforeRequest?: (request: Request, forward: () => Promise<Response>) => Promise<void | Response>,
  project: "checkout" | "sample" = "checkout",
  fixtureOptions: NativeServerOptions = {},
) {
  const repository = resolve(import.meta.dir, "../..")
  const hostSource = process.env.LAZERS_TEST_NATIVE_SERVER_ROOT
  // Use one host location before the first native read/session. macOS /var is an alias.
  const state = realpathSync(await mkdtemp(join(tmpdir(), "lazers-native-provider-server-")))
  const root = join(state, "project")
  const dataDirectory = join(state, "lazers")
  const databasePath = join(state, "opencode.sqlite")
  const configDirectory = join(state, "config")
  const xdgState = join(state, "xdg-state")
  const homeDirectory = join(state, "home")
  const isolatedEnvironment = {
    HOME: homeDirectory,
    XDG_CONFIG_HOME: join(state, "xdg-config"),
    XDG_DATA_HOME: join(state, "xdg-data"),
    XDG_STATE_HOME: xdgState,
  }
  const previousEnvironment = Object.fromEntries(
    Object.keys(isolatedEnvironment).map((key) => [key, process.env[key]]),
  ) as Record<keyof typeof isolatedEnvironment, string | undefined>
  const previousFetch = globalThis.fetch
  const requests: NativeServerFixture["requests"] = []
  const provider = new ScriptedProvider()
  if (process.env.LAZERS_NATIVE_NEGATIVE_PROBE === "tool-result")
    provider.suppressToolResultRoundtrip()
  let handler: ((request: Request) => Promise<Response>) | undefined
  let closeHost: (() => Promise<void>) | undefined
  let cleanupOwnedWorktrees: (() => Promise<void>) | undefined
  let result!: A
  let testFailed = false
  let testFailure: unknown
  let cleanupFailure: unknown
  const routeFetch = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const request =
      input instanceof Request && init === undefined ? input : new Request(input, init)
    const url = new URL(request.url)
    if (url.origin !== NATIVE_ENDPOINT)
      throw new Error(`External network is disabled in native-provider-loop tests: ${url.origin}`)
    if (!handler) throw new Error("Native ServerFetch handler has not started")
    requests.push({ method: request.method, path: `${url.pathname}${url.search}` })
    const serve = handler
    const intercepted = await beforeRequest?.(request, () => serve(request))
    if (intercepted) return intercepted
    return handler(request)
  }

  try {
    await mkdir(configDirectory, { recursive: true })
    await mkdir(homeDirectory, { recursive: true })
    if (project === "sample") {
      await $`git init --quiet --initial-branch=main ${root}`.quiet()
      await writeFile(join(root, "README.md"), "Native feature sample\n")
      await $`git -C ${root} add README.md`.quiet()
      await $`git -C ${root} commit -qm "chore: initialize sample"`.quiet()
    } else {
      await $`git clone --shared --quiet ${repository} ${root}`.quiet()
    }
    await fixtureOptions.setup?.(root, configDirectory)
    if (fixtureOptions.remoteURL)
      await $`git -C ${root} remote add origin ${fixtureOptions.remoteURL}`.quiet()
    await mkdir(join(xdgState, "opencode"), { recursive: true })
    // Report the host version the fixture actually runs: the hostSource checkout
    // when set, otherwise the installed @opencode/server. A hardcoded label would
    // misroute version-branching journeys when a scratch tree carries a newer host.
    const installedServerManifest = new URL(
      "../../node_modules/@opencode/server/package.json",
      import.meta.url,
    )
    const hostVersion = hostSource
      ? (await Bun.file(join(hostSource, "packages/server/package.json")).json()).version
      : (await Bun.file(installedServerManifest).json()).version
    await writeFile(
      join(xdgState, "opencode", "service.json"),
      JSON.stringify({
        id: `lazers-native-provider-loop-${process.pid}`,
        version: hostVersion,
        url: NATIVE_ENDPOINT,
        pid: process.pid,
      }),
    )
    Object.assign(process.env, isolatedEnvironment)
    setConfiguredScriptedProvider(provider)
    globalThis.fetch = routeFetch as unknown as typeof fetch

    await assertPluginEntrypoints()
    let lazersPackage = join(import.meta.dir, "entrypoints", "lazers")
    if (fixtureOptions.compiledPlugin) {
      const { buildServer } = await import("../../scripts/build-server.ts")
      lazersPackage = join(state, "compiled-plugin")
      await buildServer(lazersPackage)
      await symlink(
        join(import.meta.dir, "../../node_modules"),
        join(lazersPackage, "node_modules"),
        "dir",
      )
      await writeFile(join(lazersPackage, "index.ts"), 'export { default } from "./server.js"')
    }

    const [{ ServerFetch }, { OpenCode }, { Effect, Exit, Scope }] = await Promise.all([
      hostSource
        ? (import(join(hostSource, "packages/server/src/fetch.ts")) as Promise<
            typeof import("@opencode/server/fetch")
          >)
        : import("@opencode/server/fetch"),
      import("@opencode/client/promise"),
      import("effect"),
    ])
    let hostScope: import("effect/Scope").Closeable | undefined
    const options = {
      app: { version: hostVersion },
      database: { path: databasePath },
      config: {
        directory: resolve(configDirectory),
        project: false,
        claude: false,
        content: JSON.stringify({
          default_agent: "build",
          model: "lazers-native-test/fixture",
          providers: {
            "lazers-native-test": {
              name: "LAZERS scripted provider",
              package: "aisdk:native-provider-loop/scripted",
              models: {
                fixture: {
                  name: "Scripted test model",
                  limit: { context: 1_000_000, output: 32_000 },
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                },
              },
            },
            "lazers-native-decision": {
              package: "@opencode/ai/providers/openai-compatible",
              settings: {
                baseURL: "https://lazers-native-decision.invalid/v1",
                apiKey: "test",
              },
              models: {
                fixture: {
                  type: "decision",
                  package: "@opencode/ai/providers/openai-compatible/decisions",
                  limit: { context: 1_000_000, output: 32_000 },
                },
              },
            },
          },
          agents: {
            build: { model: "lazers-native-test/fixture" },
            implementor: { model: "lazers-native-test/fixture" },
            auditor: { model: "lazers-native-test/fixture" },
            verifier: { model: "lazers-native-test/fixture" },
          },
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
          policies: [
            { action: "provider.use", resource: "*", effect: "allow" },
            { action: "plugin.use", resource: "*", effect: "allow" },
          ],
          plugins: [
            ...(fixtureOptions.leadingPlugin
              ? [{ package: join(configDirectory, fixtureOptions.leadingPlugin) }]
              : []),
            {
              package: lazersPackage,
              options: {
                dataDirectory,
                fallowReview: "off",
                worktreeCopyOnWrite: fixtureOptions.worktreeCopyOnWrite,
                setupMcpApp: fixtureOptions.setupMcpApp,
              },
            },
            { package: join(import.meta.dir, "entrypoints", "scripted") },
          ],
          snapshots: false,
          watcher: { ignore: ["**/*"] },
          lsp: false,
        }),
      },
      instructions: { claude: false },
      fs: { filewatcher: false, fff: false },
      fetch: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = String(input)
        if (
          provider.decisionRepliesEnabled &&
          url.startsWith("https://lazers-native-decision.invalid/")
        ) {
          const request = new Request(input, init)
          const body = (await request.json()) as {
            questions?: Record<string, unknown>
          }
          provider.decisionQuestionNames.push(Object.keys(body.questions ?? {}))
          const answers = Object.fromEntries(
            Object.keys(body.questions ?? {}).map((key) => [
              key,
              { type: "noul", noul: fixtureOptions.decisionProbability?.(key) ?? 1 },
            ]),
          )
          provider.decisionRequests.push({
            providerID: "lazers-native-decision",
            modelID: "fixture",
            prompt: [],
          })
          return new Response(
            JSON.stringify({
              model: "fixture",
              answers,
              usage: { input_tokens: 1, output_tokens: 1 },
            }),
            { headers: { "content-type": "application/json" } },
          )
        }
        throw new Error("External network is disabled in native-provider-loop server tests")
      }) as unknown as typeof fetch,
    }
    const start = async () => {
      hostScope = await Effect.runPromise(Scope.make())
      handler = await Effect.runPromise(Scope.provide(hostScope)(ServerFetch.make(options)))
    }
    const stop = async () => {
      const closingScope = hostScope
      hostScope = undefined
      if (closingScope) await Effect.runPromise(Scope.close(closingScope, Exit.void))
      handler = undefined
    }
    const lifecycle = {
      restart: async () => {
        await stop()
        await start()
      },
    }
    closeHost = stop
    await start()
    const client = OpenCode.make({
      baseUrl: NATIVE_ENDPOINT,
      fetch: routeFetch as unknown as typeof fetch,
    })
    cleanupOwnedWorktrees = () =>
      removeOwnedNativeWorktrees(client as OpenCodeClient, root, provider)
    // Inventory routes are live snapshots; location boot starts config/plugin transforms.
    // Wait for those actual configured agents, not a delay or an explicit session model.
    const inventory = await waitFor(async () => {
      const current = await client.agent.list({ location: { directory: root } })
      return ["build", "implementor", "auditor", "verifier"].every((id) => {
        const agent = current.data.find((entry) => entry.id === id)
        return agent?.model?.providerID === "lazers-native-test" && agent.model.id === "fixture"
      })
        ? current
        : undefined
    }, `native agent configuration in ${root}`)
    if (inventory.location.directory !== root)
      throw new Error(`Unexpected native inventory location: ${inventory.location.directory}`)
    result = await run(
      client as OpenCodeClient,
      {
        version: hostVersion,
        root: resolve(root),
        state: resolve(state),
        dataDirectory: resolve(dataDirectory),
        databasePath: resolve(databasePath),
        endpoint: NATIVE_ENDPOINT,
        provider,
        requests,
      },
      lifecycle,
    )
  } catch (error) {
    testFailed = true
    testFailure = error
  } finally {
    provider.settlePendingReplies()
    try {
      await cleanupOwnedWorktrees?.()
    } catch (error) {
      cleanupFailure = error
    }
    try {
      await closeHost?.()
    } catch (error) {
      cleanupFailure ??= error
    }
    setConfiguredScriptedProvider(undefined)
    globalThis.fetch = previousFetch
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (!cleanupFailure) {
      try {
        const manifest = process.env.LAZERS_NATIVE_PROVIDER_LOOP_CLEANUP_MANIFEST
        if (manifest) await writeFile(manifest, JSON.stringify([state]))
        else await rm(state, { recursive: true, force: true })
      } catch (error) {
        cleanupFailure = error
      }
    }
  }
  if (cleanupFailure) {
    const original = testFailed ? `; scenario failed: ${String(testFailure)}` : ""
    throw new Error(
      `Native fixture retained at ${state}; cleanup failed: ${String(cleanupFailure)}${original}`,
    )
  }
  if (testFailed) throw testFailure
  return result
}

async function assertPluginEntrypoints() {
  const [lazers, scripted] = await Promise.all([
    import("./entrypoints/lazers/index.ts"),
    import("./entrypoints/scripted/index.ts"),
  ])
  if (lazers.default.id !== "lazers" || scripted.default.id !== "native-provider-loop-script")
    throw new Error("The native ServerFetch fixture did not load its expected plugin entrypoints")
}

async function removeOwnedNativeWorktrees(
  client: OpenCodeClient,
  root: string,
  provider: ScriptedProvider,
) {
  for (const sessionID of new Set(provider.modelRequests.map((request) => request.sessionID)))
    await client.experimental.session.wait({ sessionID })

  const canonicalRoot = realpathSync(root)
  const project = (await client.project.list()).find(
    (candidate) => realpathSync(candidate.canonical) === canonicalRoot,
  )
  if (!project) throw new Error(`No native project record exists for ${canonicalRoot}`)
  const worktreeRoot = `${canonicalRoot}.worktrees`
  const worktrees = (await client.worktree.list({ projectID: project.id })).filter(
    (worktree) => resolve(worktree.directory) !== canonicalRoot,
  )
  for (const worktree of worktrees) {
    if (!isWithin(worktreeRoot, worktree.directory))
      throw new Error(`Native worktree escaped the fixture root: ${worktree.directory}`)
    const status = await $`git -C ${worktree.directory} status --porcelain`.text()
    if (status.trim())
      throw new Error(`Native worktree is dirty and retained: ${worktree.directory}`)
    await client.worktree.remove({
      projectID: project.id,
      directory: worktree.directory,
      force: false,
    })
  }

  const remaining = (await client.worktree.list({ projectID: project.id })).filter(
    (worktree) => resolve(worktree.directory) !== canonicalRoot,
  )
  if (remaining.length)
    throw new Error(
      `Native worktrees remain after cleanup: ${remaining.map(({ directory }) => directory).join(", ")}`,
    )
  if (existsSync(worktreeRoot)) {
    const entries = await readdir(worktreeRoot)
    if (entries.length)
      throw new Error(`Unregistered native worktree files remain under ${worktreeRoot}`)
  }
}

function isWithin(directory: string, candidate: string) {
  const path = relative(resolve(directory), resolve(candidate))
  return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}
