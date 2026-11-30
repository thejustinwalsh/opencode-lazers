import { expect, test } from "bun:test"
import { DateTime, Effect } from "effect"
import { automataHost } from "./host.ts"

const at = (ms: number) => DateTime.makeUnsafe(ms)

function stub(input: { get?: () => unknown; runner?: () => unknown; messages?: unknown[] }) {
  const calls: { method: string; input: Record<string, unknown> }[] = []
  const call = (method: string, result: () => unknown) => (value: Record<string, unknown>) => {
    calls.push({ method, input: value })
    return Effect.sync(result)
  }
  const ctx = {
    session: {
      create: call("create", () => undefined),
      get: call("get", input.get ?? (() => ({ time: { updated: at(1) } }))),
      prompt: call("prompt", () => undefined),
      move: call("move", () => undefined),
      interrupt: call("interrupt", () => undefined),
    },
  }
  const messages = {
    message: {
      list: async () => ({ data: [...(input.messages ?? [])].reverse(), cursor: {} }),
    },
  }
  return {
    calls,
    host: automataHost(
      ctx as never,
      { session: async () => (input.runner?.() ?? null) as never },
      messages as never,
    ),
  }
}

test("create sends the exact model and effort, the folder and a parentless session", async () => {
  const { host, calls } = stub({})
  await host.create({
    id: "ses_run",
    agent: "lazers-automata",
    model: { providerID: "anthropic", id: "opus", variant: "high" },
    directory: "/work",
    title: "LZ · Watch",
    metadata: { lazersAutomataRun: "run" },
  })
  expect(calls[0]!.input).toMatchObject({
    id: "ses_run",
    agent: "lazers-automata",
    model: { providerID: "anthropic", id: "opus", variant: "high" },
    location: { directory: "/work" },
    metadata: { lazersAutomataRun: "run" },
  })
  expect("parentID" in calls[0]!.input).toBe(false)
  await host.create({ id: "ses_b", agent: "architect", directory: "/w", title: "t", metadata: {} })
  expect("model" in calls[1]!.input).toBe(false)
})

test("observe joins the live state with the execution times read after it", async () => {
  const { host } = stub({
    get: () => ({ time: { updated: at(9), busy: at(5), idle: at(8) }, outcome: "succeeded" }),
    runner: () => ({
      busy: false,
      outcome: "succeeded",
      pendingInput: false,
      pendingPermissions: 1,
      runningShells: 1,
      activeChildren: 2,
    }),
  })
  expect(await host.observe("ses_run")).toEqual({
    found: true,
    busy: false,
    busyAt: 5,
    idleAt: 8,
    outcome: "succeeded",
    pendingInput: false,
    permissions: 1,
    forms: 0,
    background: 3,
  })
  expect(await stub({ runner: () => null }).host.observe("ses_run")).toEqual({ found: false })
  await expect(
    stub({ runner: () => ({ busy: false, observationUnstable: true }) }).host.observe("ses_run"),
  ).rejects.toThrow("changed")
})

test("failure reads the newest turn's own error, not an earlier turn's", async () => {
  const error = { type: "provider", message: "No credentials" }
  expect(
    await stub({
      messages: [{ type: "user" }, { type: "idle", outcome: "failed", error }],
    }).host.failure("ses_run"),
  ).toBe("No credentials")
  expect(
    await stub({
      messages: [{ type: "idle", error }, { type: "user" }, { type: "assistant" }],
    }).host.failure("ses_run"),
  ).toBeUndefined()
})
