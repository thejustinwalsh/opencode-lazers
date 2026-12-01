import type { Plugin } from "@opencode/plugin/effect"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { Effect, Stream } from "effect"

const diagnosticNames = [
  "LAZERS host session fold failed",
  "LAZERS transcript metadata fold failed",
  "LAZERS scheduler reconciliation failed",
  "LAZERS task effort fold failed",
  "LAZERS model price-source policy projection failed",
]

export function coreStartupFixture() {
  const calls = { sessionList: 0, inboxList: 0, messageList: 0, pricePolicyRead: 0 }
  const diagnostics: string[] = []
  const client = {
    server: { info: async () => ({ pid: process.pid, version: "test" }) },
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
  const warn = console.warn
  const error = console.error

  Object.defineProperty(Service, "discover", {
    configurable: true,
    writable: true,
    value: async () => ({ url: "http://core-startup.invalid" }),
  })
  Object.defineProperty(OpenCode, "make", {
    configurable: true,
    writable: true,
    value: () => client,
  })
  console.warn = (...args) => {
    diagnostics.push(String(args[0]))
    warn.apply(console, args)
  }
  console.error = (...args) => {
    diagnostics.push(String(args[0]))
    error.apply(console, args)
  }

  return {
    calls,
    context(directory: string, projectID: string): Plugin.Context {
      return {
        app: { version: "test" },
        event: { subscribe: () => Stream.never },
        integration: { connection: { active: () => Effect.succeed(null) } },
        location: { directory, project: { id: projectID, canonical: directory } },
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
      console.warn = warn
      console.error = error
      if (discoverDescriptor) Object.defineProperty(Service, "discover", discoverDescriptor)
      if (makeDescriptor) Object.defineProperty(OpenCode, "make", makeDescriptor)
    },
  }
}
