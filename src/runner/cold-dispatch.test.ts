import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { Model } from "@opencode/schema/model"
import { SessionMessage } from "@opencode/schema/session-message"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import type { Plugin } from "@opencode/plugin/effect"
import { makeFixture } from "../../test/trajectory/fixture.ts"
import { prepareColdDispatch, registerColdDispatch } from "./cold-dispatch.ts"
import type { RunnerHost, RunnerHostMessage } from "./host.ts"
import { RunnerStore } from "./store.ts"

test("a returning input waits for its own manual compaction and survives a scheduler restart", async () => {
  const f = makeFixture()
  try {
    const sessionID = f.attempts[1]!.session_id
    const model = { providerID: "provider", id: "model" }
    let createdAt: number | undefined = 0
    let busy = false
    let activityAt = 0
    let time = 100
    let duringAdmission = () => {}
    const clock = () => time
    const retained = () => true
    const storeExpiry = (start: number) =>
      f.store.atomic((db) =>
        db
          .query(
            `INSERT OR REPLACE INTO runner_dispatch_cache(project_directory,session_id,provider,model,started_at,ttl_ms,expires_at,source)
       VALUES(?,?,?,?,?,100,?, 'default')`,
          )
          .run(
            f.repository.projectDirectory,
            sessionID,
            model.providerID,
            model.id,
            start,
            start + 100,
          ),
      )
    const controls = new Map<string, RunnerHostMessage>()
    const host = {
      session: async () => ({ id: sessionID, model, busy, activityAt, createdAt }),
      message: async (_session: string, id: string) => controls.get(id),
      requestCompaction: async (session: string, id: string, stillEligible: () => boolean) => {
        duringAdmission()
        if (!stillEligible()) return
        expect(session).toBe(sessionID)
        controls.set(id, { id, text: "", compaction: "running" })
      },
    } as unknown as RunnerHost
    const route = (id: string) => prepareColdDispatch(f.store, host, sessionID, id, retained, clock)
    expect(await route("missing-observation")).toBe("send")
    storeExpiry(1)
    expect(await route("warm")).toBe("send")
    time = 101
    createdAt = 50
    expect(await route("recreated-at-reserved-id")).toBe("send")
    createdAt = undefined
    expect(await route("unknown-birth")).toBe("send")
    createdAt = 0
    expect(await prepareColdDispatch(f.store, host, sessionID, "first", undefined, clock)).toBe(
      "send",
    )
    expect(
      await prepareColdDispatch(f.store, host, sessionID, "reassigned", () => false, clock),
    ).toBe("send")
    activityAt = 50
    expect(await route("more-recent-activity")).toBe("send")
    activityAt = 0
    busy = true
    expect(await route("next")).toBe("wait")
    expect(controls.size).toBe(0)
    busy = false
    duringAdmission = () => storeExpiry(100)
    expect(await route("refreshed-in-flight")).toBe("wait")
    expect(await route("refreshed-in-flight")).toBe("send")
    expect(controls.size).toBe(0)
    duringAdmission = () => {}
    time = 200
    expect(await route("next")).toBe("wait")
    const restart = new RunnerStore(f.repository)
    expect(await prepareColdDispatch(restart, host, sessionID, "next", undefined, clock)).toBe(
      "wait",
    )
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
    const compact: {
      sessionID: string
      result?: { summary: string; metadata?: { keepID: string } }
    } = { sessionID }
    await Effect.runPromise(hooks.get("compaction")!(compact))
    const controlID = [...controls.keys()][0]!
    expect(compact.result).toEqual({ summary: "", metadata: { keepID: controlID } })
    expect(
      await prepareColdDispatch(restart, host, sessionID, "msg_coalesced", undefined, clock),
    ).toBe("wait")
    controls.values().next().value!.compaction = "completed"
    expect(
      await prepareColdDispatch(restart, host, sessionID, "msg_coalesced", undefined, clock),
    ).toBe("compacted")
    const nativeMessages = [
      {
        type: "compaction",
        id: controlID,
        reason: "manual",
        status: "completed",
        summary: "",
        metadata: { recent: "x".repeat(750_000) },
      },
      { type: "user", id: "msg_human", text: "new instruction" },
      { type: "synthetic", id: "msg_coalesced", text: "task brief" },
    ].map((msg) => Schema.decodeUnknownSync(SessionMessage.Info)({ ...msg, time: { created: 1 } }))
    const context = {
      sessionID,
      messages: toLLMMessages(nativeMessages, Schema.decodeUnknownSync(Model.Ref)(model)),
    }
    expect(JSON.stringify(context.messages).length).toBeGreaterThan(750_000)
    await Effect.runPromise(hooks.get("context")!(context))
    expect(context.messages.map((m) => m.id)).toEqual(["msg_human", "msg_coalesced"])
    expect(JSON.stringify(context.messages)).toContain("new instruction")
    const unrelated = { sessionID, result: undefined }
    await Effect.runPromise(hooks.get("compaction")!(unrelated))
    expect(unrelated.result).toBeUndefined()
    controls.set("msg_coalesced", { id: "msg_coalesced", text: "admitted brief" })
    expect(await route("another")).toBe("wait")
    const failed = [...controls.values()].at(-1)!
    failed.compaction = "failed"
    expect(await route("another")).toBe("failed")
    expect(await route("another")).toBe("failed")
    expect(controls.size).toBe(3)
    storeExpiry(200)
    expect(await route("another")).toBe("send")
  } finally {
    f.close()
  }
})
