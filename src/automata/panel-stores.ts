import { Store } from "@opencode/plugin/gui"
import { Schema } from "effect"

export const AutomataViewSchema = Schema.Struct({
  selectedID: Schema.NullOr(Schema.String),
  archived: Schema.Boolean,
  /** Details pane: closed by default; size is the body's fraction of the panel. */
  open: Schema.Boolean,
  size: Schema.Number,
})
export type AutomataView = typeof AutomataViewSchema.Type

export const automataStores = {
  automataView: Store.session(
    Schema.Struct({ projects: Schema.Record(Schema.String, AutomataViewSchema) }),
    { projects: {} },
  ),
}
