import architectSource from "../architect.md" with { type: "text" }
import auditorSource from "../auditor.md" with { type: "text" }
import verifierSource from "../verifier.md" with { type: "text" }
import implementorSource from "../implementor.md" with { type: "text" }

const sections = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(architectSource)
if (!sections) throw new Error("Architect definition requires YAML frontmatter and a prompt")

/** Packaged role bases. Native instructions and project supplements are separate compositions. */
export const PACKAGED_AGENT_INSTRUCTIONS = {
  architect: sections[2]!.trim(),
  implementor: implementorSource.trim(),
  auditor: [implementorSource.trim(), auditorSource.trim()].join("\n\n"),
  verifier: verifierSource.trim(),
} as const

export type PackagedAgentID = keyof typeof PACKAGED_AGENT_INSTRUCTIONS
