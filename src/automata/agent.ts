import type { Plugin } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { Effect } from "effect"
import prompt from "./agent.md" with { type: "text" }
import { AUTOMATA_AGENT } from "./agent-id.ts"

/**
 * The agent of an artifact run. It keeps the person's own permissions and model configuration: a
 * rule that asks still asks, and the run shows as waiting for them.
 */
export function registerAutomataAgent(ctx: Pick<Plugin.Context, "agent">) {
  return ctx.agent
    .transform((editor) =>
      editor.update(Agent.ID.make(AUTOMATA_AGENT), (agent) => {
        agent.name = Agent.Name.make("Automata")
        agent.description = "Runs scheduled work and keeps its artifacts."
        agent.mode = "primary"
        agent.hidden = true
        agent.system = prompt.trim()
      }),
    )
    .pipe(Effect.asVoid)
}
