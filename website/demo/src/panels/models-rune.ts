import { demoModelRows, demoModelSettings, type ModelsData } from "./models-answers.ts"

const sources = [
  "models.view",
  "models.points",
  "models.catalog",
  "models.benchmark",
  "models.candidates",
] as const

/**
 * A complete, serialisable frame for the native Agents panel. The Rune playground sends this
 * object as `props.demo`; the staged production panel consumes the same rows/settings that the
 * live RPC adapters would return, so the tutorial never needs a second UI implementation.
 */
export function frame(data: ModelsData, chapter: string) {
  const view = {
    filters: { persona: null, taskKind: null, period: { from: null, to: null } },
    basis: null,
    taskID: null,
  }
  const filter = { projectDirectory: "/workspace/lazers-demo", view }
  const rows = Object.fromEntries(
    sources.map((source) => [
      source,
      demoModelRows(data, {
        source,
        filter,
        order: source === "models.catalog" ? "rank" : "chart",
      }),
    ]),
  )
  return {
    revision: `${data.pricesGeneration}:${chapter}`,
    reset: true,
    chapter,
    tab: chapter === "assign" ? "assignments" : "compare",
    compareMode: "observed",
    selected:
      chapter === "inspect" || chapter === "refresh"
        ? rows["models.points"]?.find((row) =>
            String(row.configuration_id).includes("deepseek-v4-pro"),
          )?.configuration_id
        : undefined,
    data,
    settings: demoModelSettings(data),
    rows,
  }
}

export type ModelsRuneFrame = ReturnType<typeof frame>
