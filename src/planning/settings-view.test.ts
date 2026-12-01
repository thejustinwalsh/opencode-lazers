import { expect, test } from "bun:test"
import { planningSettingsView } from "./settings-view.ts"

test("default settings show Architect decides, the default slicer and the switch on", () => {
  expect(
    planningSettingsView({ decisionModel: { kind: "architect" }, decisionSlicer: "windows" }),
  ).toEqual({
    model: { value: "architect", label: "Architect decides" },
    slicer: { value: "windows", label: "Sentence windows (default)" },
    autoDispatch: true,
  })
})

test("an external model is labelled as sending the ask off the machine", () => {
  const view = planningSettingsView({
    decisionModel: { kind: "external", providerID: "openrouter", modelID: "m" },
    decisionSlicer: "uncertainty",
    planningAutoDispatch: false,
  })
  expect(view.external).toEqual({
    providerID: "openrouter",
    modelID: "m",
    notice: "Sends the ask text to openrouter.",
  })
  expect(view).toMatchObject({ slicer: { label: "Uncertainty" }, autoDispatch: false })
})
