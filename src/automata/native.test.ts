import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const roots: string[] = []
const children = new Set<{ kill(): void; exited: Promise<number> }>()
afterEach(async () => {
  for (const child of children) child.kill()
  await Promise.allSettled([...children].map((child) => child.exited))
  children.clear()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

type Report = {
  state: string
  result: string | null
  claimed: boolean
  /** Model calls of the step, by whose turn made them. */
  run: number
  child: number
  person: number
  [fact: string]: unknown
}

/** One embedded OpenCode process per step over one database, its own home and no network. */
function processes(script: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lazers-native-")))
  roots.push(root)
  const state = join(root, "xdg")
  return async (step: string): Promise<Report> => {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "native.fixture.ts"), root, step, script],
      {
        env: {
          PATH: process.env.PATH,
          TMPDIR: process.env.TMPDIR,
          HOME: root,
          XDG_DATA_HOME: state,
          XDG_CONFIG_HOME: state,
          XDG_STATE_HOME: state,
          XDG_CACHE_HOME: state,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    children.add(child)
    const [output, errors] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    await child.exited
    children.delete(child)
    const last = output.trim().split("\n").at(-1)
    if (!last?.startsWith("{")) throw new Error(`${step}: ${output}\n${errors}`)
    return JSON.parse(last) as Report
  }
}

describe("a run ends with the report that takes its delegated work", () => {
  for (const script of ["shell", "subagent"])
    test(`${script}: every natural completion`, async () => {
      const report = await processes(script)("natural")
      expect(report.results).toEqual(["FINAL", "FINAL", "FINAL", "FINAL"])
    })

  for (const script of ["shell", "subagent", "turn"])
    test(`${script}: after a process is killed with it working`, async () => {
      const on = processes(script)
      expect(await on("crash")).toMatchObject({ state: "running" })
      const restarted = await on("restart")
      expect(restarted.state).toBe("succeeded")
      expect(restarted.result).toBe(script === "turn" ? "RESUMED" : "FINAL")
    })
})

describe("a stopped run stays stopped across restarts, and a person continues it", () => {
  for (const script of ["turn", "subagent", "shell"])
    test(`${script}: stopped before OpenCode resumes it`, async () => {
      const on = processes(script)
      await on("crash")
      expect(await on("stop")).toMatchObject({
        ...(script === "turn" ? { state: "cancelled", claimed: false } : { state: "stopping" }),
        run: 0,
        child: 0,
      })
      expect(await on("restart")).toMatchObject({
        state: "cancelled",
        run: 0,
        child: 0,
        person: 1,
      })
    })

  for (const script of ["turn", "subagent", "shell"])
    test(`${script}: killed during the stop, and OpenCode resumes it before LAZERS acts`, async () => {
      const on = processes(script)
      expect((await on("crash")).state).toBe("running")
      expect((await on("stop-killed")).state).toBe("stopping")
      // Not one step of the run or its subagent.
      expect(await on("late")).toMatchObject({
        state: "cancelled",
        claimed: false,
        run: 0,
        child: 0,
        person: 1,
      })
    })
})

describe("who takes a stopped session over", () => {
  for (const [script, kind] of [
    ["instruction", "instruction"],
    ["output-limit", undefined],
  ] as const)
    test(`not what OpenCode writes inside the turn: ${script}`, async () => {
      const report = await processes(script)("unreachable")
      expect(report).toMatchObject({ state: "cancelled", busy: false, synthetics: [kind ?? null] })
      expect(report.interrupts).toBeGreaterThan(0)
      // The hook ends it before its next request, though no interrupt of the engine's landed.
      expect(await processes(script)("unreachable-hook")).toMatchObject({
        state: "cancelled",
        busy: false,
        run: 1,
      })
    })

  test("a person's message that lands while the turn is stopped is run, steered or queued", async () => {
    expect(await processes("turn")("person-during-stop")).toMatchObject({
      state: "cancelled",
      person: 2,
    })
  })

  test("a session another LAZERS authority delegated finishes", async () => {
    expect(await processes("worker")("worker")).toMatchObject({
      state: "cancelled",
      survived: true,
      outcome: "succeeded",
    })
  })
})

describe("retained Stop input binding", () => {
  test("an original native child input taken after root Stop stays stopped", async () => {
    expect(await processes("turn")("child-late-input")).toMatchObject({
      child: 0,
      childOutcome: "interrupted",
      assignedAfterStop: true,
    })
  })
  test("a compaction does not transfer the selected original request", async () => {
    expect(await processes("turn")("compacted-stop")).toMatchObject({
      state: "cancelled",
      claimed: false,
      run: 0,
      outcome: "interrupted",
    })
  })
  test("a failed interrupt of known stopped work prevents the model request", async () => {
    expect(await processes("turn")("hook-stop-refused")).toMatchObject({
      state: "cancelled",
      claimed: false,
      run: 0,
      outcome: "failed",
    })
  })
})

describe("Stop scope preserves later unbound native children", () => {
  for (const state of ["cancelled", "stopping"])
    for (const kind of ["direct", "command"])
      test(`${kind} helper while root is ${state}`, async () => {
        expect(await processes("turn")(`later-helpers-${state}-${kind}`)).toMatchObject({
          stoppedState: state,
          survived: true,
          helper: 1,
          childOutcome: "succeeded",
          state: "cancelled",
        })
      })
})

describe("Stop captures a native child's current assignment", () => {
  for (const target of ["child", "root"])
    test(`continued native child: Stop during ${target} work`, async () => {
      expect(await processes("turn")(`followup-${target}`)).toMatchObject({
        state: "cancelled",
        claimed: false,
        afterStop: [],
        prompts: 2,
      })
    })
  test("a later person continues the same stopped child after its second assignment", async () => {
    expect(await processes("turn")("followup-child-person")).toMatchObject({
      state: "cancelled",
      afterStop: [],
      person: 1,
      prompts: 3,
      childOutcome: "succeeded",
    })
  })
})

test("runner idle decisions include native delegated work until result consumption", async () => {
  expect(await processes("shell")("runner-jobs")).toMatchObject({
    before: { pendingJobs: 1, outcome: null },
    after: { pendingJobs: 0, outcome: "succeeded" },
    result: "FINAL",
  })
})
