import { z } from "zod"

const observation = z.string().trim().min(1).max(2000)

export const SelfEvaluationPacket = z.strictObject({
  worked: observation.describe("The outcome you observed."),
  wentWrong: observation.describe("Failures or unresolved work, if any."),
  struggled: observation.describe("Friction you encountered and what you tried, if applicable."),
  recommendations: observation.describe("What would help on a future turn or at handoff."),
})
export type SelfEvaluationPacket = z.infer<typeof SelfEvaluationPacket>

export function selfEvaluationPrompt() {
  return "Use this tool to submit selfEvaluation with worked, wentWrong, struggled and recommendations. Report how this turn went in your own words. An uneventful turn can be brief."
}
