import type { SystemPart } from "@opencode/ai/effect"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { PACKAGED_AGENT_INSTRUCTIONS, type PackagedAgentID } from "./packaged-instructions.ts"
import { currentAgentID } from "./names.ts"
import { composePackagedAgentSystem, packagedPrefixLength } from "./system-composition.ts"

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
  let found = false
  const parts = request.system.flatMap((part): SystemPart[] => {
    // Keyed supplements and native instruction entries are independently authored.
    const provenance = part.metadata?.experimental
    if (
      (typeof provenance === "object" && provenance !== null && "instructions" in provenance) ||
      part.metadata?.["lazers.project-agent-supplement"]
    )
      return [part]
    const length = packagedPrefixLength(id, part.text)
    if (!length) return [part]
    const text = (found ? "" : packaged) + part.text.slice(length)
    found = true
    return text === part.text ? [part] : text ? [{ ...part, text }] : []
  })
  if (!found) parts.unshift({ type: "text", text: packaged })
  request.system.splice(0, request.system.length, ...parts)
}

export function registerPackagedAgentRequestComposition(ctx: Pick<Plugin.Context, "session">) {
  return Effect.gen(function* () {
    for (const kind of ["context", "generate", "compaction"] as const)
      yield* ctx.session.hook(kind, (request) =>
        Effect.sync(() => ensurePackagedAgentRequest(request)),
      )
  })
}
