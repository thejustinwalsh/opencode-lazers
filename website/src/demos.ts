/**
 * The page's own copy of each demo's shape: what the iframe replays (`story`, `panel`), its design
 * size, and the step captions. They are text the page must show before, or without, the iframe
 * (first paint, no JavaScript, reduced motion). scripts/build-website-demo.ts fails the build
 * when any of it differs from the compiled stories, so it cannot drift from what plays.
 */
export interface DemoDef {
  story: string
  panel: "tasks" | "radar" | "trajectory" | "models" | "review"
  size: { width: number; height: number }
  /** What the panel is, in a sentence, for the figure's text alternative. */
  summary: string
  steps: { name: string; caption: string }[]
}

export const DEMOS = {
  tasks: {
    story: "hero",
    panel: "tasks",
    size: { width: 420, height: 600 },
    summary: "The scheduler runs four tasks in an offline sync plan.",
    steps: [
      {
        name: "queue",
        caption: "LZ-202 depends on LZ-201.",
      },
      {
        name: "inspect",
        caption: "Task details include the current attempt, file count, and model.",
      },
      {
        name: "verify",
        caption: "LAZERS runs the project checks for LZ-201.",
      },
      {
        name: "next",
        caption: "LZ-201 passes. The scheduler starts LZ-202.",
      },
    ],
  },
  radar: {
    story: "radar",
    panel: "radar",
    size: { width: 420, height: 580 },
    summary: "Radar shows Architect and two workers during a sync task.",
    steps: [
      {
        name: "start",
        caption: "Flow connects each session to its model and tools.",
      },
      {
        name: "inspect",
        caption: "Monitor shows the current call and elapsed time for each worker.",
      },
      {
        name: "attention",
        caption: "One worker is waiting for an answer. The other is running.",
      },
      {
        name: "finish",
        caption: "Map shows the sessions under Architect and the tasks still queued.",
      },
    ],
  },
  trajectory: {
    story: "trajectory",
    panel: "trajectory",
    size: { width: 440, height: 700 },
    summary: "Trajectory records each attempt to fix autosave in LZ-212.",
    steps: [
      {
        name: "overview",
        caption: "The timeline aligns both attempts with their tool calls and checks.",
      },
      {
        name: "live",
        caption: "The retry adds edits, a test run, and a type check.",
      },
      {
        name: "inspect",
        caption: "The Tools filter isolates reads, edits, and shell commands.",
      },
      {
        name: "settle",
        caption: "Checks shows the failed test and both passing checks on retry.",
      },
    ],
  },
  review: {
    story: "review",
    panel: "review",
    size: { width: 440, height: 660 },
    summary: "The call graph shows two callers of retryUpload.",
    steps: [
      {
        name: "signature",
        caption: "retryUpload now takes a limit parameter.",
      },
      {
        name: "callers",
        caption: "flushQueue and resumeUpload both call retryUpload.",
      },
    ],
  },
  models: {
    story: "models",
    panel: "models",
    size: { width: 440, height: 740 },
    summary: "Agents compares model costs and lists role assignments.",
    steps: [
      {
        name: "compare",
        caption: "Cost per accepted task includes retries.",
      },
      {
        name: "inspect",
        caption: "Each point shows a model’s token usage and estimated cost.",
      },
      {
        name: "refresh",
        caption: "Updated prices change the estimate for the same DeepSeek V4 Pro run.",
      },
      {
        name: "assign",
        caption: "Role assignments apply to new workers.",
      },
    ],
  },
} as const satisfies Record<string, DemoDef>
