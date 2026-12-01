import type { Plugin } from "@opencode/plugin/effect"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { Effect, Stream } from "effect"
import { randomUUID } from "node:crypto"

const diagnosticNames = [
  "LAZERS host session fold failed",
  "LAZERS transcript metadata fold failed",
  "LAZERS scheduler reconciliation failed",
  "LAZERS task effort fold failed",
  "LAZERS model price-source policy projection failed",
]

export function coreStartupFixture() {
  const version = `core-startup-${randomUUID()}`
  const endpoint = { url: `http://${version}.invalid`, auth: undefined }
  const calls = { sessionList: 0, inboxList: 0, messageList: 0, pricePolicyRead: 0 }
  const diagnostics: string[] = []
  const client = {
    server: { info: async () => ({ pid: process.pid, version }) },
    experimental: { job: { list: async () => [] } },
    session: {
      active: async () => ({}),
      get: async () => null,
      inbox: {
        list: async () => {
          calls.inboxList++
          return []
        },
      },
      message: { get: async () => null },
    },
    message: {
      list: async () => {
        calls.messageList++
        return { data: [], cursor: {} }
      },
    },
  } as unknown as ReturnType<typeof OpenCode.make>

  const discoverDescriptor = Object.getOwnPropertyDescriptor(Service, "discover")
  const makeDescriptor = Object.getOwnPropertyDescriptor(OpenCode, "make")
  const discover = Service.discover
  const make = OpenCode.make
  const consoleMethods = ["log", "warn", "error"] as const
  const originalConsole = { log: console.log, warn: console.warn, error: console.error }

  Object.defineProperty(Service, "discover", {
    configurable: true,
    writable: true,
    value: (options) =>
      options?.version === version && options.file === undefined
        ? Promise.resolve(endpoint)
        : discover(options),
  } satisfies PropertyDescriptor & { value: typeof Service.discover })
  Object.defineProperty(OpenCode, "make", {
    configurable: true,
    writable: true,
    value: (options) => (options.baseUrl === endpoint.url ? client : make(options)),
  } satisfies PropertyDescriptor & { value: typeof OpenCode.make })
  for (const method of consoleMethods) {
    console[method] = (...args) => {
      // Effect's default logger sends a prefix followed by the message to console.log.
      for (const arg of args) if (typeof arg === "string") diagnostics.push(arg)
      originalConsole[method].apply(console, args)
    }
  }

  return {
    calls,
    context(directory: string, projectID: string, canonical = directory): Plugin.Context {
      return {
        app: { version },
        event: { subscribe: () => Stream.never },
        integration: { connection: { active: () => Effect.succeed(null) } },
        location: { directory, project: { id: projectID, canonical } },
        session: {
          get: () => Effect.succeed(null as never),
          list: () => {
            calls.sessionList++
            return Effect.succeed({ data: [], cursor: {} } as never)
          },
        },
        storage: {
          get: () => {
            calls.pricePolicyRead++
            return Effect.succeed(undefined)
          },
          set: () => Effect.void,
        },
      } as unknown as Plugin.Context
    },
    assertNoStartupDiagnostics() {
      const unexpected = diagnostics.filter((line) =>
        diagnosticNames.some((name) => line.includes(name)),
      )
      if (unexpected.length)
        throw new Error(`Unexpected core-startup diagnostics:\n${unexpected.join("\n")}`)
    },
    restore() {
      for (const method of consoleMethods) console[method] = originalConsole[method]
      if (discoverDescriptor) Object.defineProperty(Service, "discover", discoverDescriptor)
      if (makeDescriptor) Object.defineProperty(OpenCode, "make", makeDescriptor)
    },
  }
}
