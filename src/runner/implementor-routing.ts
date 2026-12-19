import type { ConfiguredDecisions } from "../planning/decision/configured.ts"
import { TaskPersonaSchema, type TaskPersona } from "../personas/schema.ts"
import type { TaskProposal } from "../task.ts"
import { systemOneClient } from "../planning/decision/system-one.ts"

const specialties = {
  ui: {
    fit: "Is creating or interpreting a visual design a primary deliverable, such as wireframing a new screen, translating a Figma frame into its first implementation, or matching a reference image? Routine rearrangement of existing components by written rules and visual regression checks alone do not qualify.",
    confirm:
      "Does the task ask the worker to deliver a wireframe or visual composition, or implement a screen to match the appearance of a supplied design reference?",
  },
  systems: {
    fit: "Does correctness primarily depend on managing state, concurrency, persistence, recovery, or a protocol between components?",
    confirm:
      "Do the acceptance criteria specify runtime behavior across components, competing operations, or a lifecycle boundary?",
  },
  "small-refactoring": {
    fit: "Is this a fully specified, local mechanical edit with low risk and no new interaction, runtime contract, or design decision?",
    confirm:
      "Could someone make this edit by following the supplied specification directly, with existing behavior preserved except for the named local correction?",
  },
} as const

const cutoff = 0.8
const predicate = (instructions: string) => ({ type: "noul" as const, instructions })

export type ImplementorDecision = {
  persona: TaskPersona | null
  reason: "confirmed" | "uncertain" | "unavailable"
  model?: string
  candidate?: keyof typeof specialties
  confidence?: number
  runnerUp?: number
  confirmation?: number
}
export type ImplementorJudge = (proposal: TaskProposal) => Promise<ImplementorDecision>

export function configuredImplementorJudge(
  decisions: Pick<ConfiguredDecisions, "select" | "transport">,
): ImplementorJudge {
  return async (proposal) => {
    const model = decisions.select()
    if (!model) return { persona: null, reason: "unavailable" }
    const client = systemOneClient(decisions.transport(model))
    const state = {
      objective: proposal.objective,
      acceptance: proposal.acceptance.map((item) => item.assertion),
      constraints: proposal.constraints,
      risk: proposal.requirements.risk,
      guidance: proposal.guidance ?? "",
      skills: proposal.requirements.skills,
      references: proposal.context.map((item) => item.reference),
    }
    const signal = AbortSignal.timeout(10_000)
    const { answers, model: modelID } = await client.systemOne(
      {
        state,
        questions: {
          ui: predicate(specialties.ui.fit),
          systems: predicate(specialties.systems.fit),
          "small-refactoring": predicate(specialties["small-refactoring"].fit),
        },
      },
      { signal },
    )
    const ranked = TaskPersonaSchema.options
      .map((persona) => ({ persona, score: answers[persona].noul }))
      .sort((a, b) => b.score - a.score)
    const { persona: candidate, score: confidence } = ranked[0]!
    const runnerUp = ranked[1]!.score
    const evidence = { candidate, confidence, runnerUp, model: modelID }
    if (
      confidence < cutoff ||
      confidence - runnerUp < 0.2 ||
      (candidate === "small-refactoring" && proposal.requirements.risk !== "low")
    )
      return { ...evidence, persona: null, reason: "uncertain" }
    const confirm = await client.systemOne(
      {
        state,
        questions: {
          fit: predicate(specialties[candidate].confirm),
        },
      },
      { signal },
    )
    const confirmation = confirm.answers.fit.noul
    return confirmation >= cutoff
      ? { ...evidence, confirmation, persona: candidate, reason: "confirmed" }
      : { ...evidence, confirmation, persona: null, reason: "uncertain" }
  }
}
