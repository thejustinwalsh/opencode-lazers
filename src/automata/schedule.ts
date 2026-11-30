import { z } from "zod"

/**
 * When an Automata runs. Pure calendar arithmetic over `Intl`, shared by the server and the panel.
 *
 * A calendar schedule names a wall-clock time in an IANA zone. The two DST edges:
 *
 * | Local time              | Occurs                                                          |
 * | ----------------------- | --------------------------------------------------------------- |
 * | skipped (spring forward) | once, moved forward by the length of the gap (02:30 → 03:30)    |
 * | repeated (fall back)     | once, at the first of the two instants                          |
 *
 * An interval schedule counts elapsed time from its anchor, so DST never moves it.
 */
const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a 24-hour time such as 09:30")

const Weekday = z.int().min(0).max(6)

export const AutomataSchedule = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("interval"),
    everyMinutes: z.int().min(1),
    /** Epoch milliseconds the interval counts from; occurrences keep this phase. */
    anchorAt: z.int(),
  }),
  z.strictObject({ kind: z.literal("daily"), time: Time }),
  z.strictObject({
    kind: z.literal("weekly"),
    time: Time,
    /** 0 is Sunday. */
    days: z
      .array(Weekday)
      .min(1, "Choose at least one day")
      .transform((days) => [...new Set(days)].toSorted((a, b) => a - b)),
  }),
  z.strictObject({
    kind: z.literal("monthly"),
    time: Time,
    /** A day the month does not have runs on its last day. */
    day: z.int().min(1).max(31),
  }),
])
export type AutomataSchedule = z.infer<typeof AutomataSchedule>

export function isTimezone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value })
    return value.length > 0
  } catch {
    return false
  }
}

export const AutomataTimezone = z
  .string()
  .min(1)
  .refine(isTimezone, "Use an IANA time zone such as Europe/Berlin")

type Wall = {
  year: number
  month: number
  day: number
  hour: number
  minute: number
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** One formatter per zone: building one costs far more than using it. Bounded by the zones in use. */
const formatters = new Map<string, Intl.DateTimeFormat>()
function formatter(timezone: string) {
  let found = formatters.get(timezone)
  if (!found) {
    found = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      calendar: "gregory",
      numberingSystem: "latn",
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    })
    formatters.set(timezone, found)
  }
  return found
}

function wallAt(instant: number, timezone: string): Wall & { second: number } {
  const parts = Object.fromEntries(
    formatter(timezone)
      .formatToParts(instant)
      .map((part) => [part.type, part.value]),
  )
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  }
}

/** The zone's UTC offset at an instant, in milliseconds. */
function offsetAt(instant: number, timezone: string): number {
  const wall = wallAt(instant, timezone)
  const asUTC = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)
  return asUTC - Math.floor(instant / 1000) * 1000
}

/**
 * The instant of a wall-clock time. The offsets a day before and a day after bracket any transition
 * beside it: a time that exists resolves to itself (the earlier instant when it occurs twice); one
 * the zone skipped is read with the offset in force before the gap, which moves it past the gap.
 */
export function instantOf(wall: Wall, timezone: string): number {
  const naive = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute)
  const before = offsetAt(naive - DAY, timezone)
  const after = offsetAt(naive + DAY, timezone)
  const candidates = [naive - before, naive - after].toSorted((a, b) => a - b)
  for (const instant of candidates)
    if (instant + offsetAt(instant, timezone) === naive) return instant
  return naive - before
}

const daysIn = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate()

function calendarDay(wall: Wall, plusDays: number) {
  const date = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + plusDays))
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    weekday: date.getUTCDay(),
  }
}

/** The first occurrence strictly after `after`. */
export function nextOccurrence(
  schedule: AutomataSchedule,
  timezone: string,
  after: number,
): number {
  if (schedule.kind === "interval") {
    const every = schedule.everyMinutes * MINUTE
    if (after < schedule.anchorAt) return schedule.anchorAt
    return schedule.anchorAt + (Math.floor((after - schedule.anchorAt) / every) + 1) * every
  }
  const [hour, minute] = schedule.time.split(":").map(Number) as [number, number]
  const today = wallAt(after, timezone)
  if (schedule.kind === "monthly") {
    for (let offset = 0; ; offset++) {
      const month = new Date(Date.UTC(today.year, today.month - 1 + offset, 1))
      const year = month.getUTCFullYear()
      const index = month.getUTCMonth() + 1
      const day = Math.min(schedule.day, daysIn(year, index))
      const instant = instantOf({ year, month: index, day, hour, minute }, timezone)
      if (instant > after) return instant
    }
  }
  for (let offset = 0; ; offset++) {
    const day = calendarDay(today, offset)
    if (schedule.kind === "weekly" && !schedule.days.includes(day.weekday)) continue
    const instant = instantOf({ ...day, hour, minute }, timezone)
    if (instant > after) return instant
  }
}

/**
 * The occurrences from `due` (itself one) up to `now`, as the newest and how many came before it. A
 * calendar schedule is walked, so a long downtime costs one step per missed occurrence.
 */
export function coalesceMissed(
  schedule: AutomataSchedule,
  timezone: string,
  due: number,
  now: number,
): { latest: number; missed: number; next: number } {
  if (schedule.kind === "interval") {
    const every = schedule.everyMinutes * MINUTE
    const missed = Math.floor((now - due) / every)
    const latest = due + missed * every
    return { latest, missed, next: latest + every }
  }
  let latest = due
  let missed = 0
  for (;;) {
    const next = nextOccurrence(schedule, timezone, latest)
    if (next > now) return { latest, missed, next }
    latest = next
    missed++
  }
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const

export function describeInterval(minutes: number): string {
  if (minutes % (24 * 60) === 0) return minutes === 1440 ? "day" : `${minutes / 1440} days`
  if (minutes % 60 === 0) return minutes === 60 ? "hour" : `${minutes / 60} hours`
  return minutes === 1 ? "minute" : `${minutes} minutes`
}

/** One line for a list row; the zone is added where it matters. */
export function describeSchedule(schedule: AutomataSchedule): string {
  switch (schedule.kind) {
    case "interval":
      return `Every ${describeInterval(schedule.everyMinutes)}`
    case "daily":
      return `Daily at ${schedule.time}`
    case "weekly": {
      const days = schedule.days.join()
      const label =
        days === "1,2,3,4,5"
          ? "Weekdays"
          : days === "0,6"
            ? "Weekends"
            : schedule.days.map((day) => WEEKDAYS[day]).join(", ")
      return `${label} at ${schedule.time}`
    }
    case "monthly":
      return `Monthly on day ${schedule.day} at ${schedule.time}`
  }
}
