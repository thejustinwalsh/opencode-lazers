import { expect, test } from "bun:test"
import { join } from "node:path"

const counts = (mode: "hold" | "release" | "late") => {
  const child = Bun.spawnSync([
    process.execPath,
    join(import.meta.dir, "wasm/copies-probe.ts"),
    mode,
  ])
  if (child.exitCode !== 0) throw new Error(child.stderr.toString())
  return JSON.parse(child.stdout.toString()) as number[]
}
// The first copies also start the runtime's own pools; growth is measured after them.
const growth = (values: number[]) => values.at(-1)! - values[1]!

for (const mode of ["release", "late"] as const)
  test.skipIf(process.platform === "win32")(
    `a retired module copy ends its analysis threads (${mode})`,
    () => {
      // Control: the same four further copies, never released, keep theirs.
      expect(growth(counts("hold"))).toBeGreaterThanOrEqual(4)
      expect(growth(counts(mode))).toBeLessThan(4)
    },
  )
