import type { FlowModel } from "../../src/radar/flow-model.ts"

/** Invented records, never connected to project data. */
export const previewFlow: FlowModel = {
  sessions: [
    {
      sessionID: "architect",
      depth: 0,
      parent: null,
      role: "Architect",
      ref: "",
      title: "Planning",
      tone: "idle",
      doing: "Reviewing work",
      doingFailed: false,
      waiting: false,
    },
    {
      sessionID: "worker",
      depth: 1,
      parent: "architect",
      role: "Implementer",
      ref: "Sample 1",
      title: "Build the dashboard",
      tone: "run",
      doing: "Editing files",
      doingFailed: false,
      waiting: false,
    },
  ],
  destinations: [
    { id: "model", name: "Example model", kind: "model", count: 2 },
    { id: "files", name: "Files", kind: "local", count: 3 },
  ],
  edges: [
    {
      sessionID: "architect",
      destID: "model",
      count: 1,
      running: false,
      heat: 0.4,
      width: 1.2,
      opacity: 0.5,
    },
    {
      sessionID: "worker",
      destID: "files",
      count: 3,
      running: true,
      heat: 1,
      width: 1.7,
      opacity: 0.8,
    },
  ],
  feed: [],
  models: [],
  running: 1,
  flows: 4,
  quiet: false,
}
export const previewTasks = [
  {
    id: "one",
    title: "Build the dashboard",
    state: "In progress",
    detail: "Example task showing a compact inspector.",
  },
  {
    id: "two",
    title: "Review the layout",
    state: "Waiting",
    detail: "Example task waiting for review.",
  },
]
