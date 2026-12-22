import { defineStory } from "../src/story.ts"
import type { DemoTask, TasksData } from "../src/panels/tasks-answers.ts"

const plan = "Offline sync"
const model = { providerID: "opencode-go", id: "muse-spark-1.3", variant: "high" }
const t = (tasks: DemoTask[]): TasksData => ({ tasks })

const queued: DemoTask[] = [
  {
    n: 201,
    title: "Persist the sync queue to disk",
    state: "running",
    plan,
    startedMin: 4,
    calls: 9,
    files: 2,
    model,
  },
  { n: 202, title: "Retry failed uploads with backoff", state: "queued", plan, after: [201] },
  { n: 203, title: "Show sync state in the status bar", state: "queued", plan, after: [202] },
  { n: 204, title: "Resolve conflicting edits by last writer", state: "queued", plan },
]
const verifying = queued.map((x) =>
  x.n === 201 ? { ...x, state: "verifying" as const, calls: 14, files: 3 } : x,
)
const accepted = queued.map((x) =>
  x.n === 201
    ? { ...x, state: "accepted" as const }
    : x.n === 202
      ? { ...x, state: "running" as const, startedMin: 0, calls: 3, model }
      : x,
)
const done = accepted.map((x) =>
  x.n === 202
    ? { ...x, state: "accepted" as const }
    : x.n === 203
      ? { ...x, state: "running" as const, startedMin: 0, calls: 2, model }
      : x,
)

export default defineStory<TasksData>({
  id: "hero",
  panel: "tasks",
  title: "Tasks",
  size: { width: 420, height: 600 },
  initial: t(queued),
  chapters: [
    {
      name: "queue",
      caption: "LZ-202 depends on LZ-201.",
      task: { n: 202, inspect: true },
    },
    {
      name: "inspect",
      caption: "Task details include the current attempt, file count, and model.",
      task: { n: 201, inspect: true },
    },
    {
      name: "verify",
      caption: "LAZERS runs the project checks for LZ-201.",
      task: { n: 201, inspect: true },
    },
    {
      name: "next",
      task: { n: 203, inspect: true },
      caption: "LZ-201 passes. The scheduler starts LZ-202.",
    },
  ],
  steps: [
    {
      at: 0,
      chapter: "queue",
      data: t(queued),
    },
    {
      at: 5000,
      chapter: "inspect",
    },
    { at: 10500, chapter: "verify", data: t(verifying) },
    { at: 14500, chapter: "next", data: t(accepted) },
    { at: 19500, data: t(done) },
  ],
  end: 23000,
})
