import { currentAgentID } from "../../agents/names.ts"
import type { Agent } from "@opencode/schema/agent"
import { PACKAGED_AGENT_INSTRUCTIONS } from "../../agents/packaged-instructions.ts"
import { nativeAgentSystem } from "../../agents/system-composition.ts"
import type { ProjectAgentSupplement } from "./store.ts"

type AgentInfo = {
  id: string
  system?: string
}

export type ProjectAgentInstructionView = {
  projectKey: string
  agentID: string
  revision: number
  packagedBase: string | null
  nativeSystem: string | null
  nativeProvenance: {
    kind: "none" | "agent-registry"
    description: string
  }
  supplement: string | null
  effectiveInstructions: string
}

const packagedBaseFor = (agentID: string) =>
  Object.hasOwn(PACKAGED_AGENT_INSTRUCTIONS, agentID)
    ? PACKAGED_AGENT_INSTRUCTIONS[agentID as keyof typeof PACKAGED_AGENT_INSTRUCTIONS]
    : null

/** Exposes only instruction text, never the native agent's request headers, body or settings. */
export function projectAgentInstructionView(
  projectKey: string,
  agent: Agent.Info | AgentInfo,
  supplement: ProjectAgentSupplement,
): ProjectAgentInstructionView {
  const role = currentAgentID(agent.id)
  const packagedBase = packagedBaseFor(role)
  const nativeSystem =
    packagedBase && role in PACKAGED_AGENT_INSTRUCTIONS
      ? nativeAgentSystem(role as keyof typeof PACKAGED_AGENT_INSTRUCTIONS, agent.system) || null
      : agent.system?.trim() || null
  const effectiveInstructions = [packagedBase, nativeSystem, supplement.instructions]
    .filter((part): part is string => Boolean(part))
    .join("\n\n")

  return {
    projectKey,
    agentID: agent.id,
    revision: supplement.revision,
    packagedBase,
    nativeSystem,
    nativeProvenance: nativeSystem
      ? {
          kind: "agent-registry",
          description:
            "Effective native agent system text; the agent API does not expose its source file.",
        }
      : { kind: "none", description: "No native agent system text is configured." },
    supplement: supplement.instructions,
    effectiveInstructions,
  }
}
