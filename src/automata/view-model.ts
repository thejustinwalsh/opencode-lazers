import type { AutomataConfig, AutomataModel } from "./contract.ts"
import { AutomataSchedule, isTimezone, nextOccurrence } from "./schedule.ts"

export type AutomataGlyph =
  | "ring"
  | "ring-progress"
  | "ring-clock"
  | "ring-pause"
  | "ring-minus"
  | "disc-check"
  | "warning"
  | "failed"
export type AutomataTone = "interactive" | "warning" | "critical" | "success" | "weak" | "neutral"
export type StateView = { word: string; glyph: AutomataGlyph; tone: AutomataTone }

const RUN_STATES: Record<string, StateView> = {
  queued: { word: "Queued", glyph: "ring", tone: "interactive" },
  launching: { word: "Starting", glyph: "ring-progress", tone: "interactive" },
  running: { word: "Running", glyph: "ring-progress", tone: "interactive" },
  waiting: { word: "Needs you", glyph: "warning", tone: "warning" },
  interrupted: { word: "Interrupted", glyph: "warning", tone: "warning" },
  succeeded: { word: "Finished", glyph: "disc-check", tone: "success" },
  failed: { word: "Failed", glyph: "failed", tone: "critical" },
  cancelled: { word: "Stopped", glyph: "ring-minus", tone: "weak" },
  skipped: { word: "Skipped", glyph: "ring-minus", tone: "weak" },
}
export const runStateView = (state: string): StateView =>
  RUN_STATES[state] ?? { word: state, glyph: "ring", tone: "neutral" }

export const isLiveRun = (state: string | null | undefined) =>
  ["queued", "launching", "running", "waiting"].includes(state ?? "")

/**
 * What an Automata's row says. A run in hand comes first, then why it needs attention, then its
 * schedule; a schedule that is fine is a state, not a success, so it is never green.
 */
export function automataStateView(row: { state: string; run_state?: string | null }): StateView {
  if (isLiveRun(row.run_state) || row.run_state === "interrupted")
    return runStateView(row.run_state!)
  if (row.state === "archived") return { word: "Archived", glyph: "ring-minus", tone: "weak" }
  if (row.state === "paused") return { word: "Paused", glyph: "ring-pause", tone: "weak" }
  if (row.run_state === "failed") return runStateView("failed")
  return { word: "Scheduled", glyph: "ring-clock", tone: "neutral" }
}

/** "in 3h", "in 5m", "2h ago": one unit, rounded down, never zero. */
export function relativeTime(instant: number, now: number): string {
  const distance = Math.abs(instant - now)
  const minutes = Math.floor(distance / 60_000)
  const text =
    minutes < 1
      ? ""
      : minutes < 60
        ? `${minutes}m`
        : minutes < 24 * 60
          ? `${Math.floor(minutes / 60)}h`
          : `${Math.floor(minutes / (24 * 60))}d`
  if (!text) return instant > now ? "in under 1m" : "now"
  return instant > now ? `in ${text}` : `${text} ago`
}

/**
 * The right side of a row: what needs a person, how long a run has worked, or when it runs next. A
 * schedule with nothing to say is empty.
 */
export function rowTime(
  row: {
    state: string
    next_due_at?: number | null
    run_state?: string | null
    run_at?: number | null
  },
  now: number,
): string {
  const view = automataStateView(row)
  if (row.run_state === "running" && row.run_at != null)
    return relativeTime(Math.min(row.run_at, now), now)
      .replace(" ago", "")
      .replace("now", view.word)
  if (isLiveRun(row.run_state) || row.run_state === "interrupted") return view.word
  if (row.state !== "active") return view.word
  if (row.next_due_at == null) return ""
  const next = row.next_due_at <= now ? "due now" : relativeTime(row.next_due_at, now)
  return row.run_state === "failed" ? `Failed · ${next}` : next
}

/** Absolute, in the Automata's zone, naming the zone when it is not the viewer's. */
export function zonedTime(
  instant: number,
  timezone: string,
  locale?: string,
  viewer = Intl.DateTimeFormat().resolvedOptions().timeZone,
): string {
  const text = new Intl.DateTimeFormat(locale, {
    timeZone: timezone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(instant)
  return timezone === viewer ? text : `${text} (${timezone})`
}

export const modelText = (model: AutomataModel | null | undefined): string =>
  model ? `${model.id}${model.variant ? ` · ${model.variant}` : ""}` : ""

export type IntervalUnit = "minutes" | "hours" | "days"
const UNIT_MINUTES: Record<IntervalUnit, number> = { minutes: 1, hours: 60, days: 1440 }

/** The editor's fields, all as typed; `draftConfig` turns them into a configuration or says why not. */
export type AutomataDraft = {
  name: string
  kind: AutomataConfig["kind"]
  prompt: string
  model: AutomataModel | null
  frequency: AutomataSchedule["kind"]
  every: string
  unit: IntervalUnit
  anchorAt: number
  time: string
  days: number[]
  day: string
  timezone: string
  location: AutomataConfig["location"]["kind"]
  directory: string
  /** A task reference such as LZ-12; the panel resolves it to the task. */
  task: string
}

export function emptyDraft(now: number, timezone: string): AutomataDraft {
  return {
    name: "",
    kind: "artifact",
    prompt: "",
    model: null,
    frequency: "daily",
    every: "6",
    unit: "hours",
    anchorAt: Math.floor(now / 60_000) * 60_000,
    time: "09:00",
    days: [1, 2, 3, 4, 5],
    day: "1",
    timezone,
    location: "project",
    directory: "",
    task: "",
  }
}

export function draftOf(config: AutomataConfig, taskReference: string | null): AutomataDraft {
  const { schedule } = config
  const base = emptyDraft(0, config.timezone)
  const interval = schedule.kind === "interval" ? schedule.everyMinutes : 360
  const unit: IntervalUnit =
    interval % 1440 === 0 ? "days" : interval % 60 === 0 ? "hours" : "minutes"
  return {
    ...base,
    name: config.name,
    kind: config.kind,
    prompt: config.prompt,
    model: config.model,
    frequency: schedule.kind,
    every: String(interval / UNIT_MINUTES[unit]),
    unit,
    ...(schedule.kind === "interval" ? { anchorAt: schedule.anchorAt } : { time: schedule.time }),
    ...(schedule.kind === "weekly" ? { days: schedule.days } : {}),
    ...(schedule.kind === "monthly" ? { day: String(schedule.day) } : {}),
    location: config.location.kind,
    directory: config.location.kind === "directory" ? config.location.directory : "",
    task: taskReference ?? "",
  }
}

export type DraftIssue = { field: keyof AutomataDraft; message: string }

function draftSchedule(draft: AutomataDraft): AutomataSchedule | DraftIssue {
  switch (draft.frequency) {
    case "interval": {
      const every = Number(draft.every)
      if (!Number.isInteger(every) || every < 1)
        return { field: "every", message: "Use a whole number of at least 1." }
      return {
        kind: "interval",
        everyMinutes: every * UNIT_MINUTES[draft.unit],
        anchorAt: draft.anchorAt,
      }
    }
    case "daily":
      return { kind: "daily", time: draft.time }
    case "weekly":
      if (!draft.days.length) return { field: "days", message: "Choose at least one day." }
      return { kind: "weekly", time: draft.time, days: draft.days.toSorted((a, b) => a - b) }
    case "monthly": {
      const day = Number(draft.day)
      if (!Number.isInteger(day) || day < 1 || day > 31)
        return { field: "day", message: "Use a day from 1 to 31." }
      return { kind: "monthly", time: draft.time, day }
    }
  }
}

/** The configuration a draft describes, or the first thing wrong with it. */
export function draftConfig(
  draft: AutomataDraft,
  taskID: string | null,
): { config: AutomataConfig } | { issue: DraftIssue } {
  const issue = (field: keyof AutomataDraft, message: string) => ({ issue: { field, message } })
  if (!draft.name.trim()) return issue("name", "Name it.")
  if (!draft.prompt.trim()) return issue("prompt", "Say what each run should do.")
  if (draft.frequency !== "interval" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.time))
    return issue("time", "Choose a time.")
  if (!isTimezone(draft.timezone)) return issue("timezone", "Choose a time zone.")
  const schedule = draftSchedule(draft)
  if ("field" in schedule) return { issue: schedule }
  if (draft.location === "directory" && !/^(\/|[A-Za-z]:[\\/])/.test(draft.directory.trim()))
    return issue("directory", "Use an absolute folder path.")
  if (draft.kind === "architect" && draft.location === "on-demand")
    return issue("location", "An Architect plans in a repository. Choose the project or a folder.")
  return {
    config: {
      name: draft.name.trim(),
      kind: draft.kind,
      prompt: draft.prompt.trim(),
      model: draft.model,
      schedule,
      timezone: draft.timezone,
      location:
        draft.location === "directory"
          ? { kind: "directory", directory: draft.directory.trim() }
          : { kind: draft.location },
      taskID,
    },
  }
}

/** The next occurrences a draft would have, for the editor's preview line. */
export function previewOccurrences(draft: AutomataDraft, now: number, count = 2): number[] {
  const made = draftConfig({ ...draft, name: "x", prompt: "x", kind: "artifact" }, null)
  if ("issue" in made) return []
  const found: number[] = []
  let after = now
  for (let i = 0; i < count; i++) {
    after = nextOccurrence(made.config.schedule, made.config.timezone, after)
    found.push(after)
  }
  return found
}
