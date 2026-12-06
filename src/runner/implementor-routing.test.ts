import { expect, test } from "bun:test"
import { validProposal } from "../../test/proposal.ts"
import { configuredImplementorJudge } from "./implementor-routing.ts"

test("specialization requires a clear fit and confirmation; Small also requires low risk", async () => {
  for (const scenario of [
    { scores: [0.94, 0.1, 0.1], confirmation: 0.93, risk: "medium", wanted: "ui", calls: 2 },
    { scores: [0.94, 0.88, 0.1], confirmation: 1, risk: "medium", wanted: null, calls: 1 },
    { scores: [0.1, 0.1, 0.99], confirmation: 1, risk: "high", wanted: null, calls: 1 },
    { scores: [0.97, 0.1, 0.1], confirmation: 0.7, risk: "low", wanted: null, calls: 2 },
  ] as const) {
    let calls = 0
    const judge = configuredImplementorJudge({
      select: () => ({ providerID: "fixture", id: "decision" }),
      transport: () => ({
        async systemOne(input) {
          calls++
          return {
            model: "fixture/decision",
            usage: { input_tokens: null, output_tokens: null },
            answers: Object.fromEntries(
              Object.keys(input.questions).map((key, i) => [
                key,
                {
                  type: "noul" as const,
                  noul: key === "fit" ? scenario.confirmation : scenario.scores[i]!,
                },
              ]),
            ),
          }
        },
      }),
    })
    const proposal = validProposal()
    proposal.requirements.risk = scenario.risk
    expect((await judge(proposal)).persona).toBe(scenario.wanted)
    expect(calls).toBe(scenario.calls)
  }
})
