# Models

- `mapping-resolver.ts` resolves persona routes; preserve the selected provider/model/effort. Catalog availability must not veto configured inference.
- `current-price-index.ts` and `valuation.ts` price measured usage from configured current market sources, independent of execution provider or subscription.
- Keep model identity separate from effort. Missing token categories are not zero; omit prices without a usable source. Chart estimates retain their contributing task cohort.
