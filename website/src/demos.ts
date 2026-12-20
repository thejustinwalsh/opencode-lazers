/**
 * The page's own copy of each demo's shape: what the iframe replays (`story`, `panel`), its design
 * size, and the step captions. They are text the page must show before, or without, the iframe
 * (first paint, no JavaScript, reduced motion). scripts/build-website-demo.ts fails the build
 * when any of it differs from the compiled stories, so it cannot drift from what plays.
 */
export interface DemoDef {
  story: string
  panel: "tasks" | "radar" | "trajectory" | "models"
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
    summary:
      "The Tasks panel: four tasks in an Offline sync plan. One runs, enters verification, is accepted once checks pass, and automatically unblocks the next dependent task.",
    steps: [
      {
        name: "queue",
        caption:
          "Tasks line up in dependency order. Every waiting task links directly to its prerequisite.",
      },
      {
        name: "inspect",
        caption:
          "Click any task to inspect its live state, active attempt, file count, and assigned model.",
      },
      {
        name: "verify",
        caption:
          "The runtime runs the verification suite before acceptance—a worker's claim alone never closes a task.",
      },
      {
        name: "next",
        caption: "Once checks pass, the task is accepted and the runtime dispatches its dependent.",
      },
    ],
  },
  radar: {
    story: "radar",
    panel: "radar",
    size: { width: 420, height: 580 },
    summary:
      "The Radar panel: live observability of Architect and two workers with their routed models and in-flight tool calls, a worker held on a question, and the project dependency Map.",
    steps: [
      {
        name: "start",
        caption:
          "Active workers appear as tasks launch; each row streams its model, status, and current tool call.",
      },
      {
        name: "inspect",
        caption:
          "Follow the active workers and their tool calls in Flow. Select a session to inspect activity.",
      },
      {
        name: "attention",
        caption: "Radar flags a worker waiting for an answer while the other worker continues.",
      },
      {
        name: "finish",
        caption:
          "Map groups workers by what they are doing. Watch one task run checks while another waits.",
      },
    ],
  },
  trajectory: {
    story: "trajectory",
    panel: "trajectory",
    size: { width: 440, height: 700 },
    summary:
      "The Trajectory panel: a task's full flight record across two attempts. Attempt 1 fails its test check; Attempt 2 streams in, passes both checks, and is accepted.",
    steps: [
      {
        name: "pick",
        caption:
          "Open LZ-212 to trace both attempts from the first failed check through acceptance.",
      },
      {
        name: "live",
        caption:
          "Attempt 2 streams onto the timeline as tool calls land, then runs tests and typecheck to reach acceptance.",
      },
      {
        name: "inspect",
        caption:
          "Select a mark to inspect a tool call or verification result. Zoom in to separate rapid edits.",
      },
      {
        name: "settle",
        caption:
          "Select the accepted attempt to review its summary and filter its recorded event log.",
      },
    ],
  },
  models: {
    story: "models",
    panel: "models",
    size: { width: 440, height: 740 },
    summary:
      "The Agents panel: compare sample runs, see how updated prices affect historical costs, and explore role assignments.",
    steps: [
      {
        name: "compare",
        caption:
          "Compare shows estimated cost per accepted task, including retries, using sample runs.",
      },
      {
        name: "inspect",
        caption:
          "Select a model point to see its measured usage and estimated cost per accepted task.",
      },
      {
        name: "refresh",
        caption:
          "Refresh the price catalog to see how the cost of the same DeepSeek V4 Pro run changes.",
      },
      {
        name: "assign",
        caption:
          "Assignments sets a provider and model for each role. Running workers keep their current model.",
      },
    ],
  },
} as const satisfies Record<string, DemoDef>
