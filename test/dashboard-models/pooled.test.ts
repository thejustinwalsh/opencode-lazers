import { expect, test } from "bun:test"
import type { ModelDecisionPriceState } from "../../src/models/decision-read.ts"
import { pooledDecisionViewParts } from "../../src/models/decision-pool.ts"
import { ModelDecisionReadInputSchema } from "../../src/models/decision-contract.ts"
import type { CurrentPricePin } from "../../src/models/valuation-schema.ts"
import { modelConfigurationID } from "../../src/models/model-identity.ts"
import { defaultModelPriceSourcePolicy } from "../../src/models/price-source-settings.ts"
import { openReadOnlyObservationLedger } from "../../src/models/observation-ledger-read.ts"
import { makeLedgerFixture } from "../models-observation-ledger/fixtures/ledger.ts"
import { rewriteAttemptFacts } from "../models-observation-ledger/fixtures/attempt-facts.ts"

const route = { providerID: "openai", modelID: "fixture-model", variant: "high" }
const timestamp = "2026-11-05T12:00:00.000Z"
function pricing(revision: number, rate?: string): ModelDecisionPriceState {
  const pin: CurrentPricePin | undefined = rate
    ? {
        route,
        productID: "openai/fixture-model",
        configurationID: modelConfigurationID(route.providerID, route.modelID, route.variant),
        semantics: "quote",
        resolution: {
          route: "resolved",
          sku: "resolved",
          configuration: "resolved",
          tier: "resolved",
          schedule: "not-applicable",
        },
        tier: {
          id: "base",
          contextTierTokens: null,
          minPromptTokens: null,
          utcStart: null,
          utcEnd: null,
        },
        rates: {
          unit: "USD per token",
          uncachedInput: rate,
          completion: rate,
          cacheRead: rate,
          cacheWrite: rate,
        },
        provenance: {
          source: "openrouter-models",
          snapshotID: `aaaaaaaa-aaaa-4aaa-8aaa-${String(revision).padStart(12, "0")}`,
          generation: revision,
          retrievedAt: timestamp,
          asOf: null,
          sourceURL: "https://openrouter.ai/api/v1/models",
          recordIndex: 0,
          recordID: "openai/fixture-model",
        },
      }
    : undefined
  const policy = defaultModelPriceSourcePolicy()
  return {
    settings: {
      policy: {
        ...policy,
        revision,
        sources: revision % 2 ? [...policy.sources].reverse() : policy.sources,
      },
      access: { openrouter: "configured", opencode: "configured", "models-dev": "configured" },
    },
    index: { indexID: `project-price-${revision}`, retrievedAt: timestamp, pins: pin ? [pin] : [] },
    freshness: "current",
  }
}

test("pool per-checkout measured retries and failed work before dividing by accepts", async () => {
  const a = makeLedgerFixture()
  const b = makeLedgerFixture()
  try {
    rewriteAttemptFacts(a.path, a.projectID, a.attempts.failed.id, route, [150])
    rewriteAttemptFacts(a.path, a.projectID, a.attempts.accepted.id, route, [350])
    rewriteAttemptFacts(b.path, b.projectID, b.attempts.adoption.id, route, [700])
    const read = (fixture: typeof a, task: string, failedOnly: boolean) => {
      const ledger = openReadOnlyObservationLedger(fixture.path, fixture.projectDirectory)
      try {
        const capture = ledger.readDecision()
        if (capture.status !== "captured") throw new Error(capture.reason)
        return {
          ...capture,
          tasks: capture.tasks
            .filter((value) => value.taskID === task)
            .map((value) => ({
              ...value,
              ...(failedOnly
                ? { acceptance: { accepted: false, acceptedAt: null, evidence: [] } }
                : {}),
            })),
        }
      } finally {
        ledger.close()
      }
    }
    const captures = new Map([
      [a.directory, read(a, a.tasks.retry!.id, false)],
      [b.directory, read(b, b.tasks.adoption!.id, true)],
    ])
    const request = ModelDecisionReadInputSchema.parse({
      scope: { projectDirectory: a.directory },
      filters: { persona: null, taskKind: null, period: { from: null, to: null } },
    })
    const build = (projects: string[], state?: ModelDecisionPriceState) =>
      pooledDecisionViewParts({
        request,
        projects,
        readCapture: (project) => captures.get(project)!,
        readPrice: async (project) => (project === a.directory ? pricing(2, "0.000001") : state),
        unpriced: pricing(0),
      })
    const single = await build([a.directory])
    const pooled = await build([a.directory, b.directory], pricing(3, "0.000003"))
    const model = pooled.inspections[0]!
    expect(model.cohort).toMatchObject({
      logicalTaskCount: 2,
      acceptedTaskCount: 1,
      failedAttemptCount: 2,
      retryAttemptCount: 1,
    })
    const baseline = single.inspections[0]!.efficiency.tokensPerAcceptedTask!
    expect(model.efficiency.tokensPerAcceptedTask).toBeGreaterThan(baseline)
    const extra = model.efficiency.tokensPerAcceptedTask! - baseline
    expect(model.efficiency.currentMarketUSDPerAcceptedTask).toBeCloseTo(
      (baseline + 3 * extra) / 1e6,
      10,
    )
    expect(pooled.contributors[0]!.contributors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          taskID: b.tasks.adoption!.id,
          projectDirectory: b.directory,
          route,
        }),
      ]),
    )
    expect(pooled.overview.context.projectPricing?.map((item) => item.policy?.revision)).toEqual([
      2, 3,
    ])
    const repriced = await build([a.directory, b.directory], pricing(4, "0.000005"))
    expect(repriced.priceIdentity).not.toBe(pooled.priceIdentity)
    expect(repriced.inspections[0]!.efficiency).toMatchObject({
      tokensPerAcceptedTask: model.efficiency.tokensPerAcceptedTask,
      currentMarketUSDPerAcceptedTask: (baseline + 5 * extra) / 1e6,
    })
    const unavailable = await build([a.directory, b.directory])
    expect(unavailable.inspections[0]!.efficiency).toMatchObject({
      tokensPerAcceptedTask: model.efficiency.tokensPerAcceptedTask,
      currentMarketUSDPerAcceptedTask: null,
    })
    expect(unavailable.overview.context.availability).toBe("partial")
  } finally {
    a.close()
    b.close()
  }
})
