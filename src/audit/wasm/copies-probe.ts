import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * Child process of fallow-lifetime.test.ts: evaluates several module copies as OpenCode's location
 * boots do, analyzes with each, drops it, and prints the native thread count after each.
 * `release` ends each copy's ownership; `late` also analyzes once more after it.
 */
const mode = process.argv[2]
const threads = () =>
  process.platform === "linux"
    ? readdirSync("/proc/self/task").length
    : Bun.spawnSync(["ps", "-M", "-p", String(process.pid)])
        .stdout.toString()
        .trim()
        .split("\n").length - 1

const root = mkdtempSync(join(tmpdir(), "lz-fallow-copies-"))
writeFileSync(join(root, "package.json"), '{"name":"copies"}')
writeFileSync(join(root, "a.ts"), "export const a = 1\n")
const counts: number[] = []
try {
  for (let copy = 0; copy < 6; copy++) {
    await (async () => {
      const module = (await import(
        `../wasm-analyzer.ts?copy=${copy}`
      )) as typeof import("../wasm-analyzer.ts")
      module.setFallowCache(false)
      const release = mode === "hold" ? undefined : module.acquireFallowAnalyzer()
      await module.wasmFallowAnalyzer.complexity({ root })
      await module.wasmFallowAnalyzer.deadCode({ root })
      if (mode === "late") {
        const running = module.wasmFallowAnalyzer.deadCode({ root })
        await release?.()
        await running
        await module.wasmFallowAnalyzer.complexity({ root })
      } else await release?.()
    })()
    for (let round = 0; round < 10; round++) {
      await Bun.sleep(30)
      Bun.gc(true)
    }
    counts.push(threads())
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
console.log(JSON.stringify(counts))
process.exit(0)
