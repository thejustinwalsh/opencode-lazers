import { schemaModules } from "../../database-schema.ts"
import { installCodeReviewSchema } from "../../code-review/comparisons/store.ts"
import { installCodeReviewDiscussionSchema } from "../../code-review/discussions/store.ts"
import { installCodeReviewSymbolSchema } from "../../code-review/symbols/store.ts"
import type { SchemaInstallationExtension } from "./contract.ts"

/** The dependent Review module publishes only durable schemas at this boundary. */
export const codeReviewInstallationExtensions: readonly SchemaInstallationExtension[] = [
  {
    name: "code-review",
    ...schemaModules["code-review"],
    install: installCodeReviewSchema,
  },
  {
    name: "code-review-discussions",
    ...schemaModules["code-review-discussions"],
    install: installCodeReviewDiscussionSchema,
  },
  {
    name: "code-review-symbols",
    ...schemaModules["code-review-symbols"],
    install: installCodeReviewSymbolSchema,
  },
]
