import type { CurrentPriceIndex } from "../../../src/models/valuation-schema.ts"

/** Synthetic cached market quotes for mechanical tests, not live model prices. */
export function quoteIndex(rate = 1): CurrentPriceIndex {
  return {
    indexID: `fixture-prices-${rate}`,
    retrievedAt: "2026-11-30T00:00:00.000Z",
    pins: ["worker", "builder"].map((modelID) => ({
      route: { providerID: "exact", modelID, variant: modelID === "worker" ? "high" : null },
      productID: `fixture/${modelID}`,
      configurationID: null,
      semantics: "quote",
      resolution: {
        route: "resolved",
        sku: "resolved",
        configuration: "not-applicable",
        tier: "not-applicable",
        schedule: "not-applicable",
      },
      tier: {
        id: null,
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
        source: "native-catalog",
        snapshotID: "33333333-3333-4333-8333-333333333333",
        generation: rate + 1,
        retrievedAt: "2026-11-30T00:00:00.000Z",
        asOf: null,
        sourceURL: "https://example.test/recorded-prices",
        recordIndex: 0,
        recordID: modelID,
      },
    })),
  }
}
