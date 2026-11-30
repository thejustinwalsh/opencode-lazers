import { schemaModules } from "../../database-schema.ts"
import { installIntegrationReviewSchema } from "../../runner/integration-review/schema.ts"
import type { SchemaInstallationExtension } from "./contract.ts"

/** Candidate-review tables install before core construction with the other required schemas. */
export const integrationReviewInstallationExtension: SchemaInstallationExtension = {
  name: "integration-review",
  ...schemaModules["integration-review"],
  install: installIntegrationReviewSchema,
}
