import { Store } from "@opencode/plugin/gui"
import { Schema } from "effect"

const View = Schema.Struct({
  selectedID: Schema.NullOr(Schema.String),
  archived: Schema.Boolean,
  /** Details pane: closed by default; size is the body's fraction of the panel. */
  open: Schema.Boolean,
  size: Schema.Number,
})
export type AutomataView = typeof View.Type

export const automataStores = {
  automataView: Store.session(Schema.Struct({ projects: Schema.Record(Schema.String, View) }), {
    projects: {},
  }),
}
