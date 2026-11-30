import { describe, expect, test } from "bun:test"
import {
  AutomataSchedule,
  coalesceMissed,
  describeSchedule,
  instantOf,
  isTimezone,
  nextOccurrence,
} from "./schedule.ts"

const at = (text: string) => Date.parse(text)
const iso = (value: number) => new Date(value).toISOString()
const NY = "America/New_York"

describe("daily occurrences", () => {
  const daily = (time: string): AutomataSchedule => ({ kind: "daily", time })

  test("the next one is strictly later and keeps the zone's wall clock", () => {
    expect(iso(nextOccurrence(daily("09:30"), "Europe/Berlin", at("2026-06-01T07:29:59Z")))).toBe(
      "2026-06-01T07:30:00.000Z",
    )
    expect(iso(nextOccurrence(daily("09:30"), "Europe/Berlin", at("2026-06-01T07:30:00Z")))).toBe(
      "2026-06-02T07:30:00.000Z",
    )
    expect(iso(nextOccurrence(daily("09:30"), "Europe/Berlin", at("2026-12-01T00:00:00Z")))).toBe(
      "2026-12-01T08:30:00.000Z",
    )
  })

  test("a wall-clock time crosses a DST change without drifting", () => {
    const before = nextOccurrence(daily("09:00"), NY, at("2026-03-07T00:00:00Z"))
    const after = nextOccurrence(daily("09:00"), NY, before)
    expect([iso(before), iso(after)]).toEqual([
      "2026-03-07T14:00:00.000Z",
      "2026-03-08T13:00:00.000Z",
    ])
  })

  test("a skipped local time runs once, moved past the gap", () => {
    const run = nextOccurrence(daily("02:30"), NY, at("2026-03-08T00:00:00-05:00"))
    expect(iso(run)).toBe("2026-03-08T07:30:00.000Z") // 03:30 EDT
    expect(iso(nextOccurrence(daily("02:30"), NY, run))).toBe("2026-03-09T06:30:00.000Z")
  })

  test("a repeated local time runs once, at its first instant", () => {
    const run = nextOccurrence(daily("01:30"), NY, at("2026-11-01T00:00:00-04:00"))
    expect(iso(run)).toBe("2026-11-01T05:30:00.000Z") // 01:30 EDT
    expect(iso(nextOccurrence(daily("01:30"), NY, run))).toBe("2026-11-02T06:30:00.000Z")
    // Between the two 01:30s the occurrence is already behind.
    expect(iso(nextOccurrence(daily("01:30"), NY, at("2026-11-01T06:00:00Z")))).toBe(
      "2026-11-02T06:30:00.000Z",
    )
  })

  test("zones with half-hour shifts and a skipped calendar day resolve", () => {
    // Lord Howe moves by 30 minutes: 02:15 is skipped, 02:45 is the moved time.
    expect(
      iso(nextOccurrence(daily("02:15"), "Australia/Lord_Howe", at("2026-10-03T12:00:00Z"))),
    ).toBe(iso(at("2026-10-04T02:45:00+11:00")))
    // Samoa had no 30 December 2011.
    const run = nextOccurrence(daily("12:00"), "Pacific/Apia", at("2011-12-29T23:00:00Z"))
    expect(run).toBeGreaterThan(at("2011-12-29T23:00:00Z"))
    expect(nextOccurrence(daily("12:00"), "Pacific/Apia", run)).toBeGreaterThan(run)
  })
})

test("weekly runs only on its days, in the zone's calendar", () => {
  const weekly = AutomataSchedule.parse({ kind: "weekly", time: "00:30", days: [5, 1, 5] })
  expect(weekly).toEqual({ kind: "weekly", time: "00:30", days: [1, 5] })
  // Monday 00:30 in Tokyo is still Sunday in UTC.
  expect(iso(nextOccurrence(weekly, "Asia/Tokyo", at("2026-11-28T00:00:00Z")))).toBe(
    "2026-11-29T15:30:00.000Z",
  )
})

test("monthly uses the last day of a shorter month", () => {
  const monthly: AutomataSchedule = { kind: "monthly", time: "08:00", day: 31 }
  let run = at("2027-01-31T09:00:00Z")
  const days: string[] = []
  for (let i = 0; i < 3; i++) {
    run = nextOccurrence(monthly, "UTC", run)
    days.push(iso(run).slice(0, 10))
  }
  expect(days).toEqual(["2027-02-28", "2027-03-31", "2027-04-30"])
})

test("an interval keeps its phase and ignores DST", () => {
  const anchorAt = at("2026-03-08T05:10:00Z")
  const schedule: AutomataSchedule = { kind: "interval", everyMinutes: 90, anchorAt }
  expect(nextOccurrence(schedule, NY, anchorAt - 1)).toBe(anchorAt)
  expect(nextOccurrence(schedule, NY, anchorAt)).toBe(anchorAt + 90 * 60_000)
  expect(nextOccurrence(schedule, NY, anchorAt + 200 * 60_000)).toBe(anchorAt + 270 * 60_000)
})

describe("missed occurrences", () => {
  test("coalesce into the newest one and count the rest", () => {
    const daily: AutomataSchedule = { kind: "daily", time: "09:00" }
    const result = coalesceMissed(
      daily,
      "UTC",
      at("2026-11-01T09:00:00Z"),
      at("2026-11-04T12:00:00Z"),
    )
    expect([iso(result.latest), result.missed, iso(result.next)]).toEqual([
      "2026-11-04T09:00:00.000Z",
      3,
      "2026-11-05T09:00:00.000Z",
    ])
  })

  test("an interval is counted without walking it", () => {
    const schedule: AutomataSchedule = { kind: "interval", everyMinutes: 1, anchorAt: 0 }
    const now = 10 * 365 * 24 * 60 * 60_000 + 5
    const result = coalesceMissed(schedule, "UTC", 60_000, now)
    expect(result.latest).toBe(now - 5)
    expect(result.next).toBe(now - 5 + 60_000)
  })
})

test("an existing wall time round-trips", () => {
  const wall = { year: 2026, month: 7, day: 4, hour: 16, minute: 5 }
  expect(iso(instantOf(wall, "Asia/Kathmandu"))).toBe("2026-07-04T10:20:00.000Z")
})

test("inputs are validated and described", () => {
  expect(isTimezone("Europe/Berlin")).toBe(true)
  expect(isTimezone("Mars/Olympus")).toBe(false)
  expect(AutomataSchedule.safeParse({ kind: "daily", time: "9:30" }).success).toBe(false)
  expect(AutomataSchedule.safeParse({ kind: "weekly", time: "09:30", days: [] }).success).toBe(
    false,
  )
  expect(describeSchedule({ kind: "weekly", time: "09:30", days: [1, 2, 3, 4, 5] })).toBe(
    "Weekdays at 09:30",
  )
  expect(describeSchedule({ kind: "interval", everyMinutes: 120, anchorAt: 0 })).toBe(
    "Every 2 hours",
  )
})
