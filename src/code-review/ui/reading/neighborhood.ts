import type { ReviewFile } from "../model/files.ts"

const AHEAD = 2

export function updateReadingNeighborhood(input: {
  complete: boolean
  ids: readonly string[]
  files: readonly ReviewFile[]
  loads: Map<string, AbortController>
  pendingLoads: Map<string, Promise<unknown>>
  explicitOwners?: ReadonlyMap<string, number>
  view(path: string): { phase: string }
  setWaiting(path: string): void
  load(path: string): Promise<unknown>
}) {
  if (!input.complete) return
  const wanted = neighborhood(input.files, input.ids)
  abortOutside(wanted, input)
  startWaiting(wanted, input)
}

function neighborhood(files: readonly ReviewFile[], ids: readonly string[]) {
  const index = new Map(files.map((file, position) => [file.path, position]))
  return new Set(
    ids.flatMap((id) => {
      const start = index.get(id)
      return start === undefined
        ? []
        : files.slice(start, start + AHEAD + 1).map((file) => file.path)
    }),
  )
}

function abortOutside(
  wanted: ReadonlySet<string>,
  input: Pick<
    Parameters<typeof updateReadingNeighborhood>[0],
    "loads" | "pendingLoads" | "view" | "setWaiting" | "explicitOwners"
  >,
) {
  for (const [path, load] of input.loads) {
    if (wanted.has(path) || (input.explicitOwners?.get(path) ?? 0) > 0) continue
    if (input.view(path).phase === "ready") continue
    load.abort()
    input.loads.delete(path)
    input.pendingLoads.delete(path)
    if (input.view(path).phase === "loading") input.setWaiting(path)
  }
}

function startWaiting(
  wanted: ReadonlySet<string>,
  input: Pick<Parameters<typeof updateReadingNeighborhood>[0], "view" | "load">,
) {
  for (const path of wanted) if (input.view(path).phase === "waiting") void input.load(path)
}
