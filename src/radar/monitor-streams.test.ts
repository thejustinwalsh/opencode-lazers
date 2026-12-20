import { expect, test } from "bun:test"
import { monitorActivity } from "./monitor-activity.ts"
import { nextActivityWindow } from "./flow-window.ts"

test("an unqualified history count is partial; activity-ordered rows bound omitted time", () => {
  const transcript = {
    items: () => [],
    loaded: () => true,
    error: () => undefined,
    before: () => 0,
    after: () => 0,
  }
  const history = { ...transcript, after: () => 3 }
  expect(monitorActivity(transcript, [], [transcript, history]).truncatedStreams).toBe(1)
  const covered = monitorActivity(
    transcript,
    [],
    [transcript, { ...history, oldestActivityAt: () => 10 }],
  )
  expect(covered).toMatchObject({ truncatedStreams: 0, recentTruncatedAt: 10 })
  expect(
    monitorActivity(transcript, [], [{ ...history, before: () => 1, oldestActivityAt: () => 10 }])
      .truncatedStreams,
  ).toBe(1)
})

test("activity bursts expand a bounded window only while recent observations are omitted", () => {
  const now = 160_000
  expect(nextActivityWindow(18, "more", 39_999, now)).toBe(18)
  expect(nextActivityWindow(18, "more", 40_000, now)).toBe(36)
  expect(nextActivityWindow(72, 8, 100_000, now)).toBe(144)
  expect(nextActivityWindow(144, 8, 100_000, now)).toBe(144)
  expect(nextActivityWindow(18, 0, 100_000, now)).toBe(18)
})

// The scenario runs in its own process (`monitor-streams.fixture.ts`): it replaces "solid-js" with
// the browser build, which must not leak into other test files.
test("a running worker whose session row arrives after its assignment is one row", async () => {
  const child = Bun.spawn([process.execPath, "run", "src/radar/monitor-streams.fixture.ts"], {
    cwd: new URL("../..", import.meta.url).pathname,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect(error).toBe("")
  expect(code).toBe(0)
  expect(output).toContain("one worker row")
}, 60_000)
