import { readFile } from "node:fs/promises"
import type { RangeSource } from "runntime/zoo"

type Shape = { elems: number; dims: number[]; dtype: "f32" }
type Slot = { loaded: boolean; data: Float32Array }
type Model = {
  [key: string]: unknown
  loadStateDict(weights: unknown, options: unknown): Promise<void>
  dispose(): void
}

/** Probe-only access to the pinned bundle's actual reader and module binder.
 * These private aliases are requalified whenever the archive changes. */
export async function installedWeights(zoo = import.meta.resolve("runntime/zoo")) {
  const source = await readFile(new URL(zoo), "utf8")
  const shared = source.match(/from "(\.\.\/classifier-[^"]+\.mjs)"/)?.[1]
  if (!shared) throw new Error("Requalify the pinned ruNNtime weight bundle")
  return (await import(new URL(shared, zoo).href)) as {
    ft(
      source: RangeSource,
      options?: { chunkBytes: number },
    ): Promise<{
      tensors: Map<string, { f32(): Promise<Float32Array> }>
    }>
    at: new () => Model
    st: new (shape: Shape) => Slot
    it: new (shape: Shape) => Slot
  }
}
