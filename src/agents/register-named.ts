import type { AgentEditor } from "@opencode/plugin/effect/agent"
import { legacyAgentID } from "./names.ts"

export function registerNamedAgent(
  editor: AgentEditor,
  id: string,
  configure: Parameters<AgentEditor["update"]>[1],
) {
  const legacy = legacyAgentID(id)
  const previous = legacy && !editor.get(id) ? editor.get(legacy) : undefined
  editor.update(id, (agent) => {
    if (previous) Object.assign(agent, structuredClone(previous), { id })
    configure(agent)
  })
  if (legacy)
    editor.update(legacy, (agent) => {
      configure(agent)
      agent.hidden = true
    })
}
