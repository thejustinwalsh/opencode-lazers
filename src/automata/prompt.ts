import type { AutomataConfig } from "./contract.ts"
import type { ArtifactRow, AutomataRunRow } from "./store.ts"
import { describeSchedule } from "./schedule.ts"

export function localTime(instant: number, timezone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(instant)
}

const states: Record<string, string> = {
  succeeded: "finished",
  failed: "failed",
  cancelled: "was stopped",
}

/**
 * The message of one run: the configured prompt, this occurrence, the previous run in full, and an
 * index of the artifacts. Older runs and artifact contents are read with the tool when needed.
 */
export function runPrompt(input: {
  config: AutomataConfig
  run: Pick<AutomataRunRow, "id" | "trigger" | "due_at" | "missed" | "input">
  prior: { latest?: AutomataRunRow; succeeded?: AutomataRunRow }
  priorLinks: { kind: string; target_id: string }[]
  artifacts: ArtifactRow[]
  task?: { id: string; reference: string }
  /** The run's own folder, when its session works elsewhere. */
  scratch?: string
}): string {
  const { config, run, prior } = input
  const at = (instant: number) => localTime(instant, config.timezone)
  const lines = [config.prompt, ""]
  if (run.input) lines.push("## Input for this run", "", run.input, "")
  lines.push(
    "## This run",
    "",
    `- Automata: ${config.name} (${describeSchedule(config.schedule)}, ${config.timezone})`,
    `- Run: ${run.id}, ${run.trigger === "scheduled" ? `due ${at(run.due_at)}` : `started by hand ${at(run.due_at)}`}`,
  )
  if (run.missed)
    lines.push(
      `- ${run.missed} earlier ${run.missed === 1 ? "occurrence" : "occurrences"} did not run; this one covers them.`,
    )
  if (input.task) lines.push(`- Task: ${input.task.reference} (${input.task.id})`)
  if (input.scratch)
    lines.push(
      `- Scratch folder: ${input.scratch}. Use it for files that do not belong in the repository; it is removed once the work this run starts is finished.`,
    )
  const { latest, succeeded } = prior
  if (latest) {
    lines.push(
      "",
      "## Previous run",
      "",
      `Run ${latest.id} ${states[latest.state] ?? latest.state} ${at(latest.ended_at ?? latest.due_at)}.`,
    )
    if (latest.error) lines.push("", latest.error)
    if (latest.result) lines.push("", latest.result)
    const linked = input.priorLinks.filter((link) => link.kind !== "session")
    if (linked.length)
      lines.push(
        "",
        "It produced:",
        ...linked.map(
          (link) => `- ${link.kind === "planning" ? "draft plan" : link.kind} ${link.target_id}`,
        ),
      )
    if (succeeded && succeeded.id !== latest.id && succeeded.result)
      lines.push(
        "",
        `The last run that finished, ${succeeded.id} on ${at(succeeded.ended_at ?? succeeded.due_at)}:`,
        "",
        succeeded.result,
      )
  }
  if (input.artifacts.length)
    lines.push(
      "",
      "## Artifacts",
      "",
      "Read one with `lz-automata` `read-artifact` before you change it.",
      "",
      ...input.artifacts.map(
        (artifact) =>
          `- ${artifact.name} (${artifact.media_type}, revision ${artifact.revision}, ${artifact.bytes} bytes, updated ${at(artifact.updated_at)})`,
      ),
    )
  return lines.join("\n")
}
