import { currentAgentID } from "../agents/names.ts"
import { z } from "zod"
import { WorkerPersona } from "../runner/schema.ts"

/** The agents LAZERS starts, in display order. OpenCode's own built-ins are not here. */
export const LAZERS_AGENTS = [
  { agentID: "architect", label: "Architect" },
  { agentID: "implementor", label: "Implementor" },
  { agentID: "auditor", label: "Auditor" },
  { agentID: "verifier", label: "Verifier" },
  { agentID: "planning", label: "Planning agents" },
  { agentID: "gambit-builder", label: "Gambit Builder" },
] as const

/** The fixed subjects displayed by the Models assignments panel. */
export const MODEL_ASSIGNMENT_SUBJECTS = [
  ...WorkerPersona.options,
  ...LAZERS_AGENTS.map(({ agentID }) => agentID),
] as const

const NativeAgentID = z.string().min(1).max(200)

/**
 * What a model route is saved for: a worker persona (UI, Systems, Small task) or a whole agent.
 * Both live in the one versioned mapping store, so agent routes get the same layers (all
 * projects, this project), revisions and history as persona routes.
 */
// Legacy aliases normalize to another valid subject without changing the JSON Schema shape.
export const ModelMappingSubject = z.union([WorkerPersona, NativeAgentID]).overwrite(currentAgentID)
export type ModelMappingSubject = z.infer<typeof ModelMappingSubject>

export const ModelMappingSubjectKind = z.enum(["persona", "native-agent"])
export type ModelMappingSubjectKind = z.infer<typeof ModelMappingSubjectKind>

export const isAgentSubject = (subject: string, kind?: ModelMappingSubjectKind): boolean =>
  kind === undefined ? !WorkerPersona.safeParse(subject).success : kind === "native-agent"

const agentLabels: Record<string, string> = {
  architect: "Architect",
  implementor: "Implementor",
  auditor: "Auditor",
  verifier: "Verifier",
  planning: "Planning agents",
  "gambit-builder": "Gambit Builder",
}

export function modelSubjectLabel(
  subject: ModelMappingSubject,
  kind?: ModelMappingSubjectKind,
): string {
  if (!isAgentSubject(subject, kind)) {
    return {
      ui: "UI",
      systems: "Systems",
      "small-refactoring": "Small task / refactoring",
    }[subject as z.infer<typeof WorkerPersona>]
  }
  return Object.hasOwn(agentLabels, subject) ? agentLabels[subject]! : subject
}
