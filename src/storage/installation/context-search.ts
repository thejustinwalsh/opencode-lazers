import { installContextSourceSearchSchema } from "../../context/search/store.ts"
import { schemaModules } from "../../database-schema.ts"
import type { SchemaInstallationExtension } from "./contract.ts"

export const contextSearchInstallation: readonly SchemaInstallationExtension[] = [
  {
    name: "context-source-search",
    ...schemaModules["context-source-search"],
    install: installContextSourceSearchSchema,
  },
]
