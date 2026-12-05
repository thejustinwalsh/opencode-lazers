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
  gambitBuilder: {
    question:
      "Does the report explain which project package use and cited source support a candidate, or why the available evidence supported none?",
    followUp:
      "Identify the observed package use and source behind the candidate, or the evidence that limited the search.",
  },
  comprehension: {
    question:
      "Does the report ground its conclusion about what a builder would understand in a specific passage of the plan?",
    followUp: "Identify the passage reviewed and explain what a builder could infer from it.",
  },
  grounding: {
    question:
      "Does the report compare a concrete plan claim with the repository evidence the reviewer actually checked?",
    followUp: "Name a plan claim, its repository evidence and the resulting verdict.",
  },
  readiness: {
    question:
      "Does the report support its readiness verdict with an observable behavior, an open decision, or an acceptance check reviewed in this plan?",
    followUp: "Describe the behavior or acceptance check that supports the readiness verdict.",
  },
  critic: {
    question:
      "Does the report tie an assumption or risk it examined to evidence in the plan and explain its consequence?",
    followUp: "Identify a reviewed assumption, the evidence for it and what follows from it.",
  },
  "zoom-out": {
    question:
      "Does the report support its conclusion about reuse, scope, or the underlying problem with an alternative actually considered?",
    followUp:
      "Identify an alternative considered and what observation supports keeping or simplifying the plan.",
  },
  implementation: {
    question:
      "Does the packet's worked answer identify the requested behavior and an observation in the supplied candidate evidence?",
    followUp:
      "Identify the requested behavior and the observation that supports the worked answer.",
  },
  audit: {
    question:
      "Does the packet's worked answer account for the audit's changed behavior and findings in the supplied evidence?",
    followUp:
      "Account for the changed behavior and the finding or clean verdict with observations.",
  },
  integrationAudit: {
    question:
      "Does the packet's worked answer account for the reviewed commit's findings, checks and final commit in the supplied report?",
    followUp:
      "Account for each participant, changed behavior and declared check in the reviewed commit.",
  },
  architectTask: {
    question:
      "Does the packet's worked answer identify the assigned decision and support the next action with supplied evidence?",
    followUp: "Identify the decision, its evidence and the resulting next action.",
  },
  projectAgent: {
    question:
      "Does the packet's worked answer identify the role's deliverable and an observation establishing it in the supplied evidence?",
    followUp: "Identify the deliverable and the observation that establishes it.",
  },
  verification: {
    question:
      "Does the packet's worked answer report the user-facing action and an observation from the specified candidate and environment?",
    followUp:
      "Report the action and the observation that distinguishes a real pass from setup success.",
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

// Priority orders the clarification sent to the author. Each predicate addresses the report.
const packetDrill = [
  [
    "worked",
    "Does `packet.worked` identify an outcome of this particular turn?",
    "Describe the result you observed on this task.",
  ],
  [
    "wentWrong",
    "Does the author explicitly report a particular failure or the absence of failures in `packet.wentWrong`?",
    "Tell us what went wrong or remains unresolved, or say that nothing did.",
  ],
  [
    "struggled",
    "Does `packet.struggled` describe friction during the work or explicitly say the work went smoothly?",
    "Describe where you got stuck and what you tried, or say that you encountered no obstacle.",
  ],
  [
    "recommendations",
    "Does `packet.recommendations` give a relevant next step, a lesson, or an explicit conclusion that no follow-up is needed?",
    "Share a useful follow-up or lesson, or say that no follow-up is needed.",
  ],
] as const

function predicate(instructions: string, criteria?: { true: string; false: string }) {
  return { type: "noul" as const, instructions, ...(criteria ? { criteria } : {}) }
}

/** The cheap broad review decides whether a more specific classification is needed. */
export function configuredCompletionJev(decisions: ConfiguredDecisions): CompletionJevJudge {
  return async ({ role, packet, evidence, previousScore, signal }) => {
    const model = decisions.select()
    if (!model)
      return {
        accepted: true,
        feedback: "Architect decides. The authored packet is available for handoff.",
      }

    const client = systemOneClient(decisions.transport(model))
    const drill = completionJevQuestions[role]
    const { answers: screen } = await client.systemOne(
      {
        state: { packet },
        questions: {
          informative: predicate(
            "Could a reader tell what work took place from the report in `packet` alone?",
            {
              true: "The account identifies an actual action, outcome, problem or observation from the turn.",
              false:
                "The account consists of acknowledgments, stock phrases, or generic claims with no identifiable work.",
            },
          ),
        },
      },
      { signal },
    )
    const threshold = reviewProgression.threshold
    if (screen.informative.noul < threshold) return { accepted: false, feedback: packetDrill[0][2] }

    const questions = Object.fromEntries(
      packetDrill.map(([key, prompt]) => [
        key,
        predicate(prompt, {
          true: `The words in packet.${key} directly communicate the information asked for.`,
          false: `The words in packet.${key} are a generic acknowledgment or leave the answer implicit. Information elsewhere cannot fill this gap.`,
        }),
      ]),
    )
    const { answers } = await client.systemOne(
      {
        state: { packet, evidence: (JSON.stringify(evidence) ?? "").slice(0, 12000) },
        questions: { ...questions, grounded: predicate(drill.question) },
      },
      { signal },
    )
    const fieldAnswers: Record<string, { noul: number }> = answers
    for (const [key, , feedback] of packetDrill)
      if (fieldAnswers[key]!.noul < threshold) return { accepted: false, feedback }
    const score = answers.grounded.noul
    const accepted = score >= threshold || (previousScore !== undefined && score >= previousScore)
    return accepted ? { accepted, score } : { accepted, score, feedback: drill.followUp }
  }
}
