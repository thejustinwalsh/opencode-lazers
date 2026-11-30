import { afterEach, expect, test } from "bun:test"
import { at, automataFixture } from "./automata.fixture.ts"
import { AutomataWake, automataWake, projectsToWake } from "./wake.ts"
import { PROJECT_RECONCILIATION_INTERVAL_MS } from "../runner/scheduler-coordinator.ts"

const open: ReturnType<typeof automataFixture>[] = []
afterEach(() => {
  while (open.length) open.pop()!.close()
})
const NINE = at("2026-11-29T09:00:00Z")

function wakeFixture(loaded: () => string[]) {
  const f = automataFixture()
  open.push(f)
  const timers: { run: () => void; delay: number; cleared: boolean }[] = []
  const booted: string[] = []
  const errors: unknown[] = []
  const wake = new AutomataWake(f.path, {
    boot: async (directory) => {
      booted.push(directory)
    },
    loaded,
    clock: {
      now: () => f.clock.now,
      set: (run, delay) => {
        const timer = { run, delay, cleared: false }
        timers.push(timer)
        return timer
      },
      clear: (handle) => {
        ;(handle as { cleared: boolean }).cleared = true
      },
    },
    onError: (error) => errors.push(error),
  })
  const armed = () => timers.filter((timer) => !timer.cleared).at(-1)
  return { f, wake, booted, errors, armed, timers }
}

test("with nothing scheduled there is no timer", async () => {
  const { wake, timers, booted } = wakeFixture(() => [])
  await wake.check()
  expect(timers).toEqual([])
  expect(booted).toEqual([])
})

test("an unloaded project is booted when its Automata is due, and not before", async () => {
  const { f, wake, booted, armed } = wakeFixture(() => [])
  await f.create()
  await wake.check()
  expect(booted).toEqual([])
  expect(armed()!.delay).toBe(PROJECT_RECONCILIATION_INTERVAL_MS)
  f.clock.now = NINE - 1000
  await wake.check()
  expect(armed()!.delay).toBe(1000)
  f.clock.now = NINE
  armed()!.run()
  await Bun.sleep(0)
  expect(booted).toEqual([f.project])
})

test("a loaded project claims its own; one with a run in flight is booted after a restart", async () => {
  let loaded: string[] = []
  const { f, wake, booted } = wakeFixture(() => loaded)
  const id = await f.create()
  loaded = [f.project]
  f.clock.now = NINE
  await wake.check()
  expect(booted).toEqual([])
  await f.engine.tick()
  expect(projectsToWake(f.path)).toEqual([{ directory: f.project, at: 0 }])
  loaded = []
  await wake.check()
  expect(booted).toEqual([f.project])
  f.host.finish(f.runs(id)[0]!.session_id, "succeeded")
  await f.engine.tick()
  f.operations.setState({ id, state: "paused" })
  expect(projectsToWake(f.path)).toEqual([])
})

test("every unloaded project with due work is booted, however many there are", async () => {
  const { f, wake, booted } = wakeFixture(() => [])
  const projects = Array.from({ length: 1203 }, (_, i) => `/project-${i}`)
  f.repository.atomic((db) => {
    const insert = db.query(
      `INSERT INTO automata(id,project_directory,project_id,name,kind,state,revision,schedule_json,timezone,next_due_at,created_at,updated_at)
       VALUES(?,?,'p','n','artifact','active',1,'{}','UTC',?,1,1)`,
    )
    // Two each: a project is one boot whatever it holds.
    for (const project of projects)
      for (const due of [NINE, NINE - 1]) insert.run(crypto.randomUUID(), project, due)
  })
  f.clock.now = NINE
  await wake.check()
  expect(booted.toSorted()).toEqual(projects.toSorted())
})

test("a project that cannot boot is tried again and does not stop the others", async () => {
  const { f, wake, armed } = wakeFixture(() => [])
  await f.create()
  f.clock.now = NINE
  const failing = new AutomataWake(f.path, {
    boot: async () => {
      throw new Error("no service")
    },
    loaded: () => [],
    clock: { now: () => f.clock.now, set: () => ({}), clear: () => {} },
    onError: () => {},
  })
  await failing.check()
  await wake.check()
  expect(armed()!.delay).toBe(PROJECT_RECONCILIATION_INTERVAL_MS)
})

test("a boot that never answers does not hold the others or the next check", async () => {
  const { f } = wakeFixture(() => [])
  await f.create()
  const timers: number[] = []
  const booted: string[] = []
  const wake = new AutomataWake(f.path, {
    boot: (directory) => {
      booted.push(directory)
      return directory === f.project ? new Promise(() => {}) : Promise.resolve()
    },
    loaded: () => [],
    clock: {
      now: () => f.clock.now,
      set: (_run, delay) => timers.push(delay),
      clear: () => {},
    },
  })
  f.repository.atomic((db) =>
    db.exec(`INSERT INTO automata(id,project_directory,project_id,name,kind,state,revision,schedule_json,timezone,next_due_at,created_at,updated_at)
      VALUES('z','/zz','p','n','artifact','active',1,'{}','UTC',1,1,1)`),
  )
  f.clock.now = NINE
  wake.changed()
  wake.changed()
  await Bun.sleep(0)
  expect(booted.filter((directory) => directory === f.project)).toHaveLength(1)
  expect(booted).toContain("/zz")
  expect(timers).toEqual([300_000, 300_000])
})

test("a newer plugin generation takes over the process wake", () => {
  const { f } = wakeFixture(() => [])
  const deps = { boot: async () => {}, loaded: () => [] }
  const first = automataWake(f.path, "one", deps)
  expect(automataWake(f.path, "one", deps)).toBe(first)
  const second = automataWake(f.path, "two", deps)
  expect(second).not.toBe(first)
  second.stop()
})
