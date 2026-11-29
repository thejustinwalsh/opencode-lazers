import { expect, test } from "bun:test"
import type { SystemPart } from "@opencode/ai/effect"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { PACKAGED_AGENT_INSTRUCTIONS } from "./packaged-instructions.ts"
import {
  ensurePackagedAgentRequest,
  registerPackagedAgentRequestComposition,
} from "./request-composition.ts"
import { composePackagedAgentSystem } from "./system-composition.ts"

test.each(Object.keys(PACKAGED_AGENT_INSTRUCTIONS))(
  "native post-config system overwrite cannot remove %s's outgoing packaged base",
  (agentID) => {
    const id = agentID as keyof typeof PACKAGED_AGENT_INSTRUCTIONS
    const base = PACKAGED_AGENT_INSTRUCTIONS[id]
    const agent = {
      id,
      system: composePackagedAgentSystem(id, base, undefined),
      model: { providerID: "native-provider", modelID: "native-model" },
      permissions: [{ action: "fixture-policy", resource: "*", effect: "deny" }],
    }
    // OpenCode 2.4.2's post ConfigAgentPlugin replaces the package transform's system.
    agent.system = "OWNED_NATIVE_SYSTEM"
    const registered = structuredClone(agent)
    const native: SystemPart = { type: "text", text: agent.system, metadata: { native: true } }
    const instructions: SystemPart = {
      type: "text",
      text: "OWNED_AGENTS\nOWNED_SUPPLEMENT",
      metadata: { experimental: { instructions: [{ key: "owned", text: "OWNED_SUPPLEMENT" }] } },
    }
    const request = {
      agent: id,
      system: [native, instructions],
      model: agent.model,
      tools: { owned: { description: "untouched" } },
      options: { temperature: 0.2, nativeOption: "untouched" },
    }
    const unchanged = { model: request.model, tools: request.tools, options: request.options }
    ensurePackagedAgentRequest(request)
    ensurePackagedAgentRequest(request)
    const text = request.system.map((part) => part.text).join("\n")
    for (const canary of [
      `<!-- lazers:packaged-agent:${id}:start -->`,
      `<!-- lazers:packaged-agent:${id}:end -->`,
      "OWNED_NATIVE_SYSTEM",
      "OWNED_AGENTS",
      "OWNED_SUPPLEMENT",
    ])
      expect(text.split(canary)).toHaveLength(2)
    expect(text).toContain(base)
    expect(request.system[1]).toBe(native)
    expect(request.system[2]).toBe(instructions)
    expect({ model: request.model, tools: request.tools, options: request.options }).toEqual(
      unchanged,
    )
    expect(agent).toEqual(registered)
  },
)

test("an already composed Root request remains unchanged; custom agents remain native-only", () => {
  const composed: SystemPart = {
    type: "text",
    text: composePackagedAgentSystem("architect", PACKAGED_AGENT_INSTRUCTIONS.architect, undefined),
  }
  const root = { agent: "architect", system: [composed] }
  ensurePackagedAgentRequest(root)
  expect(root.system).toEqual([composed])
  const custom = { agent: "owned-custom", system: [{ type: "text", text: "Native" } as SystemPart] }
  const before = structuredClone(custom)
  ensurePackagedAgentRequest(custom)
  expect(custom).toEqual(before)
})

test("primary, generate and compaction request hooks all restore the packaged base", async () => {
  const calls = new Map<
    string,
    (request: { agent: string; system: SystemPart[] }) => Effect.Effect<void>
  >()
  const ctx = {
    session: {
      hook(
        kind: string,
        run: (request: { agent: string; system: SystemPart[] }) => Effect.Effect<void>,
      ) {
        calls.set(kind, run)
        return Effect.void
      },
    },
  } as unknown as Pick<Plugin.Context, "session">
  await Effect.runPromise(Effect.scoped(registerPackagedAgentRequestComposition(ctx)))
  expect([...calls.keys()]).toEqual(["context", "generate", "compaction"])
  for (const run of calls.values()) {
    const request = {
      agent: "lazers-implementor",
      system: [{ type: "text", text: "Native" } as SystemPart],
    }
    await Effect.runPromise(run(request))
    await Effect.runPromise(run(request))
    expect(request.system).toHaveLength(2)
    expect(request.system[0]!.text).toContain(PACKAGED_AGENT_INSTRUCTIONS["lazers-implementor"])
    expect(request.system[1]!.text).toBe("Native")
  }
})
