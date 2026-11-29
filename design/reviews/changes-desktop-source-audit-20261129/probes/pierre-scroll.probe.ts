// LZ-307 audit probe (not a product test). Run from the repository root:
//   bun run design/reviews/changes-desktop-source-audit-20261129/probes/pierre-scroll.probe.ts
// One-shot Vite/Solid build of pierre-scroll-entry.tsx (no server), evaluated in Happy DOM,
// mirroring test/code-review/renderer-lifecycle. Prints JSON observations; asserts nothing.
import { Window } from "happy-dom"
import { readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "vite"
import solid from "vite-plugin-solid"

const repositoryRoot = fileURLToPath(new URL("../../../..", import.meta.url))
const outDir = join(repositoryRoot, "node_modules/.cache/lz307-pierre-scroll-probe")

await build({
  configFile: false,
  root: repositoryRoot,
  logLevel: "silent",
  plugins: [solid()],
  resolve: { conditions: ["browser", "development", "module"] },
  build: {
    emptyOutDir: true,
    minify: false,
    outDir,
    target: "esnext",
    lib: {
      entry: fileURLToPath(new URL("./pierre-scroll-entry.tsx", import.meta.url)),
      name: "PierreScrollProbe",
      formats: ["iife"],
      fileName: "probe",
    },
  },
})

const dom = new Window({ url: "https://review.localhost", width: 800, height: 600 })
const errors: string[] = []
dom.console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "))
dom.console.warn = (...args: unknown[]) => errors.push(`warn: ${args.map(String).join(" ")}`)
try {
  dom.eval(await readFile(join(outDir, "probe.iife.js"), "utf8"))
  const result = await (dom as unknown as { __PROBE_RESULT: Promise<unknown> }).__PROBE_RESULT
  console.log(JSON.stringify({ result, errors }, null, 2))
} finally {
  await dom.happyDOM.abort()
  await rm(outDir, { recursive: true, force: true })
}
