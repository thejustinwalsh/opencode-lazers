import { fileURLToPath } from "node:url"
import {
  MODELS_SOURCES,
  modelBenchmarkColumns,
  modelCandidateColumns,
  modelCatalogColumns,
  modelPointColumns,
  modelViewColumns,
  modelViewDetail,
} from "../src/streams/sources/models-ref.ts"
import { writeRuneGeneratedFile } from "./rune-generated-file.ts"

const columns = {
  [MODELS_SOURCES.candidates]: modelCandidateColumns,
  [MODELS_SOURCES.view]: { ...modelViewColumns, ...modelViewDetail },
  [MODELS_SOURCES.benchmark]: modelBenchmarkColumns,
  [MODELS_SOURCES.catalog]: modelCatalogColumns,
  [MODELS_SOURCES.points]: modelPointColumns,
}
await writeRuneGeneratedFile(
  fileURLToPath(new URL("../desktop/rune/models-sources.js", import.meta.url)),
  `// Generated from canonical Models stream references.\nmodule.exports = ${JSON.stringify({ columns }, null, 2)}\n`,
)
