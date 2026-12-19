import { fileURLToPath } from "node:url"
import { writeRuneGeneratedFile } from "./rune-generated-file.ts"

const source = await Bun.file(new URL("../src/models/chart-layout.ts", import.meta.url)).text()
const transformed = new Bun.Transpiler({ loader: "ts" }).transformSync(source)
if (/^import\s/m.test(transformed))
  throw new Error("Model chart layout is no longer a standalone pure module")
const exports = [...transformed.matchAll(/^export (?:const|function) (\w+)/gm)].map(
  (match) => match[1],
)
if (!exports.includes("layoutChart") || !exports.includes("paretoFrontier"))
  throw new Error("Model chart layout exports changed")
await writeRuneGeneratedFile(
  fileURLToPath(new URL("../desktop/rune/model-chart-layout.js", import.meta.url)),
  `// @ts-nocheck\n// Generated from src/models/chart-layout.ts.\n${transformed.replace(/^export (?=const|function)/gm, "")}\nmodule.exports = { ${exports.join(", ")} }\n`,
)
