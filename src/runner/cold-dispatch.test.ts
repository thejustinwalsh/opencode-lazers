import { expect, test } from "bun:test"
import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { makeFixture } from "../../test/trajectory/fixture.ts"
import { prepareColdDispatch, registerColdDispatch } from "./cold-dispatch.ts"
import type { RunnerHost, RunnerHostMessage } from "./host.ts"
import { RunnerStore } from "./store.ts"

test("a returning input waits for its own manual compaction and survives a scheduler restart", async () => {
  const f = makeFixture()
  try {
    const sessionID = f.attempts[1]!.session_id
    let busy = true
    const controls = new Map<string, RunnerHostMessage>()
    const host = {
      session: async () => ({ busy }),
      message: async (_session: string, id: string) => controls.get(id),
      requestCompaction: async (session: string, id: string) => {
        expect(session).toBe(sessionID)
        controls.set(id, { id, text: "", compaction: "running" })
      },
    } as unknown as RunnerHost
    expect(await prepareColdDispatch(f.store, host, sessionID, "warm", false)).toBe(true)
    expect(await prepareColdDispatch(f.store, host, sessionID, "next", true)).toBe(false)
    expect(controls.size).toBe(0)
    busy = false
    expect(await prepareColdDispatch(f.store, host, sessionID, "next", true)).toBe(false)
    const restart = new RunnerStore(f.repository)
    expect(await prepareColdDispatch(restart, host, sessionID, "next", false)).toBe(false)
    expect(controls.size).toBe(1)
    const hooks = new Map<string, (event: unknown) => Effect.Effect<void>>()
    const ctx = {
      session: {
        hook: (name: string, fn: (event: unknown) => Effect.Effect<void>) =>
          Effect.sync(() => {
            hooks.set(name, fn)
          }),
      },
    }
    await Effect.runPromise(
      Effect.scoped(registerColdDispatch(ctx as unknown as Plugin.Context, restart, host)),
    )
    const compact: { sessionID: string; result?: { summary: string } } = { sessionID }
    await Effect.runPromise(hooks.get("compaction")!(compact))
    expect(compact.result).toEqual({ summary: "" })
    controls.values().next().value!.compaction = "completed"
    expect(await prepareColdDispatch(restart, host, sessionID, "next", false)).toBe(true)
    const context = {
      sessionID,
      messages: [
        { id: "old", text: "x".repeat(750_000) },
        { id: "next", text: "task brief" },
      ],
    }
    await Effect.runPromise(hooks.get("context")!(context))
    expect(context.messages).toEqual([{ id: "next", text: "task brief" }])
    const unrelated = { sessionID, result: undefined }
    await Effect.runPromise(hooks.get("compaction")!(unrelated))
    expect(unrelated.result).toBeUndefined()
  } finally {
    f.close()
  }
})
