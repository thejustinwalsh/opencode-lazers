import { expect, test } from "bun:test"
import { shippedFindingProviders } from "../../../src/code-review/findings/providers.ts"

test("findings publish only analyzers installed and proven through bundled WASM", () => {
  expect(shippedFindingProviders.map(({ provider }) => provider).sort()).toEqual([
    "cccc",
    "gitleaks",
    "jscpd",
  ])
  // TypeScript API, reachability, diagnostics, paired-test and comment rules
  // remain absent until their analyzer capabilities pass the installed-package probe.
  expect(
    shippedFindingProviders
      .map(({ provider }) => provider)
      .filter((provider) =>
        /typescript|api-ts|reach-ts|diag-ts|shape|comments|paired-test|assertion/i.test(provider),
      ),
  ).toEqual([])
})
