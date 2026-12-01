import { Schema } from "effect"

export const RadarViewSchema = Schema.Struct({
  scope: Schema.Literals(["session", "project"]),
  // A retired diagnostics view still decodes and reads as "map".
  view: Schema.Literals(["monitor", "map", "flow", "timeline", "lifecycle"]),
  includeUnmanagedSessions: Schema.Boolean,
  planID: Schema.NullOr(Schema.String),
  taskID: Schema.NullOr(Schema.String),
  selectedMapID: Schema.NullOr(Schema.String),
  selectedTransition: Schema.NullOr(Schema.Number),
  selectedState: Schema.NullOr(Schema.String),
  split: Schema.optionalKey(Schema.Number),
  visualScroll: Schema.Number,
  visualScrollLeft: Schema.optionalKey(Schema.Number),
  detailScroll: Schema.Number,
  detailScrollLeft: Schema.optionalKey(Schema.Number),
  monitorSplit: Schema.optionalKey(Schema.Number),
  details: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        open: Schema.optionalKey(Schema.Boolean),
        size: Schema.optionalKey(Schema.Number),
      }),
    ),
  ),
  showIdle: Schema.optionalKey(Schema.Boolean),
  monitorSessionID: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

export type RadarView = typeof RadarViewSchema.Type

export const initialRadarView: RadarView = {
  scope: "session",
  view: "map",
  includeUnmanagedSessions: false,
  planID: null,
  taskID: null,
  selectedMapID: null,
  selectedTransition: null,
  selectedState: null,
  visualScroll: 0,
  visualScrollLeft: 0,
  detailScroll: 0,
  detailScrollLeft: 0,
  showIdle: false,
  monitorSessionID: null,
}

/** Defaults, not a write: a supplied explicit collapse still wins. */
const initialDashboardRadarView: RadarView = {
  ...initialRadarView,
  scope: "project",
  view: "flow",
  details: { flow: { open: true } },
}

/** Normalize independently of the native session's store and defaults. */
export function dashboardRadarView(saved?: Partial<Omit<RadarView, "view">> & { view?: unknown }) {
  const view = saved?.view
  return {
    ...initialDashboardRadarView,
    ...saved,
    scope: "project",
    view: view === "monitor" || view === "map" || view === "lifecycle" ? view : "flow",
    details: { ...saved?.details, flow: { open: true, ...saved?.details?.flow } },
  } satisfies RadarView
}
