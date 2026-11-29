import { Agent } from "@opencode/plugin/effect"
import type { Plugin } from "@opencode/plugin/effect"
import { Schema } from "effect"
import source from "./architect.md" with { type: "text" }
import { PACKAGED_AGENT_INSTRUCTIONS } from "./agents/packaged-instructions.ts"
import { composePackagedAgentSystem } from "./agents/system-composition.ts"
import { applyAgentRoute } from "./models/agent-route-apply.ts"
import type { AgentRouteReader } from "./models/agent-route-apply.ts"

const sections = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(source)
if (!sections) throw new Error("Architect definition requires YAML frontmatter and a prompt")
const metadata: unknown = Bun.YAML.parse(sections[1]!)
if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
  throw new Error("Architect frontmatter must be an object")
}

export const architect = Schema.decodeUnknownSync(Agent.Info)({
  ...Agent.Info.default(Agent.ID.make("architect")),
  ...metadata,
  id: "architect",
  system: PACKAGED_AGENT_INSTRUCTIONS.architect,
})

/**
 * The Architect's definition. When a LAZERS route is set for it (this project's, else the shared
 * one) the agent's model, and its effort, are that route; otherwise the native OpenCode
 * configuration stands. `ctx.agent.reload()` re-runs this after the route is saved.
 */
export function registerArchitect(
  ctx: { agent: Pick<Plugin.Context["agent"], "transform"> },
  routes?: AgentRouteReader,
) {
  return ctx.agent.transform((editor) => {
    // In OpenCode 2.2.5, update creates missing IDs. No repository file is needed.
    editor.update(architect.id, (agent) => {
      // Apply authored metadata, not Agent.Info's default request or permissions.
      Object.assign(agent, metadata)
      agent.name = architect.name
      agent.description = architect.description
      agent.mode = architect.mode
      agent.hidden = architect.hidden
      agent.system = composePackagedAgentSystem(
        "architect",
        PACKAGED_AGENT_INSTRUCTIONS.architect,
        agent.system,
      )
      const set = routes?.("architect")
      if (set) applyAgentRoute(agent, set.route)
    })
  })
}
