import type { SystemPart } from "@opencode/ai/effect"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { PACKAGED_AGENT_INSTRUCTIONS, type PackagedAgentID } from "./packaged-instructions.ts"
import { currentAgentID } from "./names.ts"
import { composePackagedAgentSystem } from "./system-composition.ts"

/**
 * Native agent configuration runs after package transforms and may replace `agent.system`.
 * Ensure the packaged base at the final mutable request boundary without rewriting native parts,
 * their provenance/cache metadata, or session instruction entries.
 */
export function ensurePackagedAgentRequest(request: { agent: string; system: SystemPart[] }) {
  const role = currentAgentID(request.agent)
  if (!Object.hasOwn(PACKAGED_AGENT_INSTRUCTIONS, role)) return
  const id = role as PackagedAgentID
  const packaged = composePackagedAgentSystem(id, PACKAGED_AGENT_INSTRUCTIONS[id], undefined)
  if (request.system.some((part) => part.text.includes(packaged))) return
  request.system.unshift({ type: "text", text: packaged })
}

export function registerPackagedAgentRequestComposition(ctx: Pick<Plugin.Context, "session">) {
  return Effect.gen(function* () {
    for (const kind of ["context", "generate", "compaction"] as const)
      yield* ctx.session.hook(kind, (request) =>
        Effect.sync(() => ensurePackagedAgentRequest(request)),
      )
  })
}
