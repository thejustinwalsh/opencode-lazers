import { Store } from "@opencode/plugin/gui/main"
import type { Persisted } from "@opencode/plugin/gui"
import { Schema } from "effect"
import { modelsInitialPreference, ModelsPreferenceSchema } from "../models/panel-shared.ts"
import { dashboardRadarView, RadarViewSchema } from "../radar/view-preferences.ts"

const View = Schema.Struct({
  split: Schema.optionalKey(Schema.Number.check(Schema.isBetween({ minimum: 25, maximum: 75 }))),
  // Older saved Dashboard views can have this tab selected. The shell falls back to Tasks.
  tab: Schema.optionalKey(Schema.Literals(["tasks", "automata", "models"])),
  radar: Schema.optionalKey(RadarViewSchema),
  models: Schema.optionalKey(ModelsPreferenceSchema),
  owner: Schema.optionalKey(Schema.String),
})

export const dashboardStores = {
  dashboardView: Store.global(
    Schema.Struct({
      server: Schema.optionalKey(Schema.String),
      scope: Schema.Record(Schema.String, Schema.String),
      views: Schema.Record(Schema.String, View),
    }),
    { scope: {}, views: {} },
  ),
}

export type DashboardStore = Persisted<
  typeof dashboardStores.dashboardView.schema.Type,
  typeof dashboardStores.dashboardView.schema.Type
>

export function dashboardPreferences(store: DashboardStore, key: () => string) {
  const read = () => store.value.views[key()]
  const save = (change: Partial<typeof View.Type>) => {
    const id = key()
    if (!id) return
    store.update((draft) => {
      draft.views[id] = { ...draft.views[id], ...change }
    })
  }
  const models = () => read()?.models ?? modelsInitialPreference
  const radar = () => dashboardRadarView(read()?.radar)
  return { read, save, models, radar }
}
