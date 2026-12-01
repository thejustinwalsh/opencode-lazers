import { copyFileSync, watch } from "node:fs"
import { fileURLToPath } from "node:url"
import {
  GITLEAKS_SERVER_ASSETS,
  GITLEAKS_SERVER_ENTRIES,
} from "../src/code-review/providers/gitleaks/build-contribution.ts"
import {
  SYMBOLS_SERVER_ASSETS,
  SYMBOLS_SERVER_ASSET_SOURCES,
  SYMBOLS_SERVER_ENTRIES,
} from "../src/code-review/symbols/build-contribution.ts"

const root = fileURLToPath(new URL("..", import.meta.url))

/**
 * Bundles LAZERS' own source into dist/server.js (the package's server entry) plus the
 * worker scripts it spawns beside it. Dependencies stay external so the host and Node
 * resolution keep one shared copy and native assets keep working. OpenCode then watches a
 * single file, and source edits do not reload live plugins until this build runs.
 */
export const serverEntries = [
  ["src/index.ts", "server.js"],
  ["src/context/processor.ts", "processor.js"],
  ["src/context/repo-worker.ts", "repo-worker.js"],
  ["src/models/decision-worker.ts", "decision-worker.js"],
  ["src/runner/transition-indexes-worker.ts", "transition-indexes-worker.js"],
  ["src/audit/fallow-worker.ts", "fallow-worker.js"],
  ["src/code-review/structural/difftastic-worker.ts", "difftastic-worker.js"],
  ["src/code-review/structural/index.ts", "code-review-structural.js"],
  ...SYMBOLS_SERVER_ENTRIES,
  ["src/code-review/providers/cccc/index.ts", "code-review-cccc.js"],
  ["src/code-review/providers/cccc/code-review-cccc-worker.ts", "code-review-cccc-worker.js"],
  ["src/code-review/providers/jscpd/index.ts", "jscpd-provider.js"],
  ["src/code-review/providers/jscpd/jscpd-worker.ts", "jscpd-worker.js"],
  ["src/code-review/providers/gitleaks/index.ts", "code-review-gitleaks.js"],
  ...GITLEAKS_SERVER_ENTRIES,
  ["src/code-review/providers/typescript/index.ts", "code-review-typescript-surface.js"],
  ["src/code-review/providers/typescript/index.ts", "code-review-typescript.js"],
  [
    "src/code-review/providers/typescript/language-service-worker.ts",
    "code-review-typescript-worker.js",
  ],
  ["src/audit/fallow-thread.ts", "fallow-thread.js"],
  ["src/streams/reader-worker.ts", "reader-worker.js"],
  ["src/trajectory/effort-worker.ts", "effort-worker.js"],
  ["src/retention/retention-reader-worker.ts", "retention-reader-worker.js"],
] as const

export const serverAssets = [
  "fallow.wasm",
  "fallow-threads.wasm",
  "difftastic.wasm.gz",
  "cccc.wasm",
  "jscpd.wasm",
  GITLEAKS_SERVER_ASSETS[0][1],
  ...SYMBOLS_SERVER_ASSETS,
] as const

const serverAssetSources = {
  "fallow.wasm": "src/audit/wasm/fallow.wasm",
  "fallow-threads.wasm": "src/audit/wasm/fallow-threads.wasm",
  "difftastic.wasm.gz": "src/code-review/structural/difftastic.wasm.gz",
  "cccc.wasm": "src/code-review/providers/cccc/wasm/cccc.wasm",
  "jscpd.wasm": "src/code-review/providers/jscpd/jscpd.wasm",
  [GITLEAKS_SERVER_ASSETS[0][1]]: GITLEAKS_SERVER_ASSETS[0][0],
  ...SYMBOLS_SERVER_ASSET_SOURCES,
} satisfies Record<(typeof serverAssets)[number], string>

export async function buildServer() {
  for (const [entry, file] of serverEntries) {
    const result = await Bun.build({
      entrypoints: [`${root}${entry}`],
      outdir: `${root}dist`,
      naming: file,
      target: "bun",
      format: "esm",
      packages: "external",
      external: ["bun:sqlite"],
    })
    if (!result.success) throw new AggregateError(result.logs, `Server build failed: ${entry}`)
  }
  // The workers load these modules beside their bundles through wasmURL.
  for (const module of serverAssets)
    copyFileSync(`${root}${serverAssetSources[module]}`, `${root}dist/${module}`)
}

if (import.meta.main) {
  await buildServer()
  if (process.argv.includes("--watch")) {
    let timer: ReturnType<typeof setTimeout> | undefined
    watch(`${root}src`, { recursive: true }, () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        buildServer().then(
          () => console.log("dist/server.js rebuilt"),
          (error) => console.error(error),
        )
      }, 150)
    })
    console.log("Watching src; each rebuild reloads live plugins")
    await new Promise(() => {})
  }
}
