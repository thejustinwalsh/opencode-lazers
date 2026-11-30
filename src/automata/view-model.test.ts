import { describe, expect, test } from "bun:test"
import { AutomataConfig } from "./contract.ts"
import {
  automataStateView,
  draftConfig,
  draftOf,
  emptyDraft,
  modelText,
  previewOccurrences,
  relativeTime,
  rowTime,
  runStateView,
  zonedTime,
} from "./view-model.ts"

const now = Date.parse("2026-11-29T08:00:00Z")
const MINUTE = 60_000

test("a row shows the run in hand, then what needs attention, then its schedule", () => {
  const word = (state: string, run_state?: string) => automataStateView({ state, run_state }).word
  expect(word("paused", "running")).toBe("Running")
  expect(word("active", "waiting")).toBe("Needs you")
  expect(word("active", "interrupted")).toBe("Interrupted")
  expect(word("paused", "failed")).toBe("Paused")
  expect(word("active", "failed")).toBe("Failed")
  expect(word("active", "succeeded")).toBe("Scheduled")
  expect(word("archived")).toBe("Archived")
  expect(automataStateView({ state: "active", run_state: "succeeded" }).tone).not.toBe("success")
})

test("only a finished run is green, and no two states share word and glyph", () => {
  const states = [
    "queued",
    "launching",
    "running",
    "waiting",
    "interrupted",
    "stopping",
    "succeeded",
    "failed",
    "cancelled",
    "skipped",
  ]
  const views = states.map(runStateView)
  expect(views.filter((view) => view.tone === "success").map((view) => view.word)).toEqual([
    "Finished",
  ])
  expect(new Set(views.map((view) => view.word)).size).toBe(states.length)
})

test("times read as one unit", () => {
  expect(relativeTime(now + 3 * 60 * MINUTE + 59 * MINUTE, now)).toBe("in 3h")
  expect(relativeTime(now - 26 * 60 * MINUTE, now)).toBe("1d ago")
  expect(relativeTime(now + 10_000, now)).toBe("in under 1m")
  expect(rowTime({ state: "active", next_due_at: now - 1 }, now)).toBe("due now")
  expect(rowTime({ state: "paused", next_due_at: null }, now)).toBe("Paused")
  expect(
    rowTime({ state: "active", next_due_at: now + 60 * MINUTE, run_state: "failed" }, now),
  ).toBe("Failed · in 1h")
  expect(rowTime({ state: "active", run_state: "waiting", run_at: now }, now)).toBe("Needs you")
  expect(rowTime({ state: "active", run_state: "running", run_at: now }, now)).toBe("Running")
  expect(
    rowTime(
      { state: "active", next_due_at: now, run_state: "running", run_at: now - 5 * MINUTE },
      now,
    ),
  ).toBe("5m")
  expect(zonedTime(now, "Asia/Tokyo", "en-US", "UTC")).toMatch(/Nov 29.*5:00.PM \(Asia\/Tokyo\)$/)
  expect(zonedTime(now, "UTC", "en-US", "UTC")).toMatch(/Nov 29.*8:00.AM$/)
})

describe("the editor's draft", () => {
  const filled = () => ({ ...emptyDraft(now, "Europe/Berlin"), name: " Watch ", prompt: " Look. " })

  test("round-trips every schedule and location", () => {
    for (const change of [
      { frequency: "daily" as const },
      { frequency: "weekly" as const, days: [5, 1] },
      { frequency: "monthly" as const, day: "31" },
      { frequency: "interval" as const, every: "90", unit: "minutes" as const },
      { frequency: "interval" as const, every: "2", unit: "days" as const },
      { location: "directory" as const, directory: "/work/repo" },
      { location: "on-demand" as const },
      { model: { providerID: "anthropic", id: "opus", variant: "high" } },
    ]) {
      const made = draftConfig({ ...filled(), ...change }, "task-1")
      if (!("config" in made)) throw new Error(made.issue.message)
      expect(AutomataConfig.parse(made.config)).toEqual(made.config)
      const again = draftConfig(draftOf(made.config, "LZ-1"), "task-1")
      expect(again).toEqual(made)
    }
  })

  test("names the first thing that is wrong", () => {
    const issue = (change: Partial<ReturnType<typeof filled>>) => {
      const made = draftConfig({ ...filled(), ...change }, null)
      return "issue" in made ? made.issue.field : undefined
    }
    expect(issue({})).toBeUndefined()
    expect(issue({ name: " " })).toBe("name")
    expect(issue({ prompt: "" })).toBe("prompt")
    expect(issue({ time: "" })).toBe("time")
    expect(issue({ timezone: "Nope" })).toBe("timezone")
    expect(issue({ frequency: "interval", every: "1.5" })).toBe("every")
    expect(issue({ frequency: "weekly", days: [] })).toBe("days")
    expect(issue({ frequency: "monthly", day: "32" })).toBe("day")
    expect(issue({ location: "directory", directory: "work" })).toBe("directory")
    expect(issue({ kind: "architect", location: "on-demand" })).toBeUndefined()
  })

  test("previews its next occurrences before it has a name", () => {
    const draft = { ...emptyDraft(now, "UTC"), time: "09:30" }
    expect(previewOccurrences(draft, now).map((at) => new Date(at).toISOString())).toEqual([
      "2026-11-29T09:30:00.000Z",
      "2026-11-30T09:30:00.000Z",
    ])
    expect(previewOccurrences({ ...draft, time: "" }, now)).toEqual([])
  })
})

test("a model reads as its id and effort", () => {
  expect(modelText({ providerID: "p", id: "opus", variant: "high" })).toBe("opus · high")
  expect(modelText(null)).toBe("")
})
