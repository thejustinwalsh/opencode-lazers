import { z } from "zod"

const observation = z.string().trim().min(1).max(2000)
export const SelfEvaluationPacket = z.strictObject({
  worked: observation.describe("Which requested behavior or result did you observe?"),
  wentWrong: observation.describe("Which failure did you observe, or what evidence shows none?"),
  struggled: observation.describe("Which obstacle did you encounter and what did you try?"),
  recommendations: observation.describe(
    "What should the next role do, or why is no follow-up needed?",
  ),
})
export type SelfEvaluationPacket = z.infer<typeof SelfEvaluationPacket>
