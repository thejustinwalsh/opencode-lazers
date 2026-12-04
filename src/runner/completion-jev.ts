import type { ConfiguredDecisions } from "../planning/decision/configured.ts"
import { reviewProgression } from "../review/progression.ts"
import { systemOneClient } from "../webgpu/system-one.ts"
import type { SelfEvaluationPacket } from "./completion-packet.ts"

/**
 * The semantic questions that follow the mechanical gate for each managed role.
 * Mechanical checks remain runtime-owned. Jev only guides the agent's authored
 * packet and never changes the task phase by itself.
 */
export const completionJevQuestions = {
  implementation: {
    question:
      "What requested behavior now works, and which observation proves it on this candidate?",
    followUp:
      "Which acceptance item is supported only by an assertion? Supply the observation or narrow the claim.",
  },
  audit: {
    question:
      "Which changed behavior did this audit challenge, and what evidence supports each finding or the clean verdict?",
    followUp:
      "For the weakest finding, identify the observable failure or transition that establishes it.",
  },
  integrationAudit: {
    question:
      "Can this reviewed commit land, and what evidence supports the report's findings, checks and final commit?",
    followUp:
      "Which participant, changed behavior or declared check lacks a disposition on the final commit?",
  },
  architectTask: {
    question:
      "Which decision resolved the assigned question, and what evidence supports the next action?",
    followUp: "Identify the unresolved tradeoff and what it changes for the next person or agent.",
  },
  projectAgent: {
    question:
      "What deliverable did the task require of this role, and what observation establishes it?",
    followUp: "Identify the first acceptance condition that still needs an observation.",
  },
  verification: {
    question:
      "What happened when the user-facing action ran on the specified candidate and environment?",
    followUp: "Which action or observation distinguishes a real pass from a setup success?",
  },
} as const

export type CompletionJevRole = keyof typeof completionJevQuestions

export type CompletionJevJudge = (input: {
  role: CompletionJevRole
  packet: SelfEvaluationPacket
  previousScore?: number
  evidence: unknown
  signal?: AbortSignal
}) => Promise<{ accepted: boolean; score?: number; feedback?: string }>

export function completionJevPrompt(role: CompletionJevRole) {
  const drill = completionJevQuestions[role]
  return `Answer this question using the passing check results: ${drill.question}`
}

/** Adapter for the configured decision model. Callers persist its disposition before replying. */
export function configuredCompletionJev(decisions: ConfiguredDecisions): CompletionJevJudge {
  return async ({ role, packet, evidence, previousScore, signal }) => {
    const model = decisions.select()
    if (!model)
      return {
        accepted: true,
        feedback: "Architect decides. The authored packet is available for handoff.",
      }

    const drill = completionJevQuestions[role]
    const result = await systemOneClient(decisions.transport(model)).systemOne(
      {
        state: { packet, evidence: (JSON.stringify(evidence) ?? "").slice(0, 12000) },
        questions: {
          grounded: {
            type: "noul",
            instructions: drill.question,
            criteria: {
              true: "The authored packet answers the question with an observation supported by the supplied evidence.",
              false: drill.followUp,
            },
          },
        },
      },
      { signal },
    )
    const score = result.answers.grounded.noul
    const accepted =
      score >= reviewProgression.threshold ||
      (previousScore !== undefined && score >= previousScore)
    return accepted ? { accepted, score } : { accepted, score, feedback: drill.followUp }
  }
}
