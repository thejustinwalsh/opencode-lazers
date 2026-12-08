import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import { Window } from "happy-dom"
import { rmSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "vite"
import solid from "vite-plugin-solid"
import {
  makeCodeReviewFixture,
  type CodeReviewFixture,
  type CodeReviewFixtureResources,
} from "../../../src/code-review/analysis/test-fixture.ts"
import { CodeReviewIntegrationSchema } from "../../../src/code-review/integrations/contract.ts"
import { CodeReviewIntegrationTargetStore } from "../../../src/code-review/integrations/target-store.ts"
import type { ReaderPool } from "../../../src/streams/pool.ts"
import type { StreamsService } from "../../../src/streams/rpc.ts"
import { prepareLandedComparisons, setupNativeConsumers } from "./native-consumers.ts"

type Entry = typeof import("./live-controls-entry.tsx")
type HappySelect = InstanceType<typeof dom.HTMLSelectElement>
const dom = new Window({ url: "https://changes.localhost" })
const globals = [
  "window",
  "document",
  "Node",
  "Element",
  "HTMLElement",
  "Document",
  "DocumentFragment",
  "Text",
  "Event",
  "navigator",
  "requestAnimationFrame",
] as const
const previous = new Map<string, PropertyDescriptor | undefined>()
const resources: CodeReviewFixtureResources = { roots: [], repositories: [] }
const pools: ReaderPool[] = []
const streamServices: StreamsService[] = []
const mounted: Array<() => void> = []
let mountControls!: Entry["mountControls"]
const otherID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"

beforeAll(async () => {
  for (const name of globals) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value: name === "requestAnimationFrame" ? dom.requestAnimationFrame.bind(dom) : dom[name],
    })
  }
  const outDir = fileURLToPath(
    new URL("../../../node_modules/.cache/changes-live-controls", import.meta.url),
  )
  await build({
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser", "development", "module"] },
    plugins: [solid()],
    build: {
      outDir,
      emptyOutDir: true,
      minify: false,
      target: "esnext",
      lib: {
        entry: fileURLToPath(new URL("./live-controls-entry.tsx", import.meta.url)),
        formats: ["es"],
        fileName: "live-controls",
      },
      rolldownOptions: { output: { codeSplitting: false } },
    },
  })
  mountControls = ((await import(pathToFileURL(`${outDir}/live-controls.js`).href)) as Entry)
    .mountControls
}, 120_000)

afterEach(async () => {
  for (const dispose of mounted.splice(0)) dispose()
  for (const service of streamServices.splice(0)) service.dispose()
  for (const pool of pools.splice(0)) await pool.close()
  for (const repository of resources.repositories.splice(0)) repository.close()
  for (const root of resources.roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
afterAll(() => {
  for (const [name, descriptor] of previous)
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else delete (globalThis as never as Record<string, unknown>)[name]
})

const until = async (what: string, condition: () => boolean) => {
  for (let i = 0; i < 300; i++) {
    if (condition()) return
    await Bun.sleep(10)
  }
  throw new Error(`Timed out: ${what}`)
}
const legacyID = (id: number) => `00000000-0000-4000-8000-${id.toString(16).padStart(12, "0")}`

/** `count` landings of a task, one per millisecond from `at`, in an existing plan. */
function land(fixture: CodeReviewFixture, taskID: string, count: number, at: number) {
  return fixture.repository.atomic((db) =>
    Array.from({ length: count }, (_, index) =>
      legacyID(
        db
          .query<{ id: number }, [string, string, string, number]>(
            `INSERT INTO runner_transitions(plan_id,task_id,version,event,payload,created_at)
             VALUES(?,?,1,'TASK_INTEGRATION_RECORDED',?,?) RETURNING id`,
          )
          .get(
            fixture.planID,
            taskID,
            JSON.stringify({ artifact: fixture.first, head: fixture.second }),
            at + index,
          )!.id,
      ),
    ),
  )
}

async function setup() {
  const fixture = makeCodeReviewFixture(resources)
  fixture.repository.insert({ ...fixture.repository.get(fixture.taskID)!, id: otherID })
  const landed = await prepareLandedComparisons(fixture)
  // The proven range sits behind three windows of older landings.
  const older = land(fixture, fixture.taskID, 120, 100)
  fixture.repository.atomic((db) => {
    for (const [id, at] of [
      [landed.baseRecord.id, 1_000],
      [landed.headRecord.id, 1_001],
    ] as const)
      db.query(
        `UPDATE code_review_integrations SET created_at=?,
           integration_json=json_set(integration_json,'$.createdAt',?) WHERE integration_id=?`,
      ).run(at, at, id)
  })
  const native = setupNativeConsumers(fixture, { pools, streamServices })
  const reviewed = await native.transport.markReviewed(
    landed.base.comparison,
    "live-controls",
    new AbortController().signal,
  )
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const api = mountControls(root as never, {
    taskID: fixture.taskID,
    projectDirectory: fixture.projectDirectory,
    request: { mode: "attempt" },
    baselines: [reviewed],
  })
  let disposed = false
  const dispose = () => {
    if (!disposed) api.dispose()
    disposed = true
  }
  mounted.push(dispose)
  const select = (label: string) =>
    root.querySelector(`select[aria-label="${label}"]`) as unknown as HappySelect
  const values = (label = "Actual integration") =>
    [...(select(label)?.querySelectorAll("option") ?? [])].map(
      (option) => (option as { value: string }).value,
    )
  const press = (label: string, key: "ArrowDown" | "ArrowUp") => {
    const list = select(label)
    list.selectedIndex = key === "ArrowDown" ? list.options.length - 1 : 0
    list.dispatchEvent(new dom.KeyboardEvent("keydown", { key, bubbles: true }))
  }
  const wheel = (label: string, deltaY: number) =>
    select(label).dispatchEvent(new dom.WheelEvent("wheel", { deltaY, bubbles: true }))
  let revision = 100
  /** What the host's write hook tells the reader pool. */
  const written = (...tables: string[]) => native.pool.revision(revision++, tables)
  return {
    fixture,
    landed,
    older,
    native,
    reviewed,
    api,
    dispose,
    select,
    values,
    press,
    wheel,
    written,
  }
}

const signal = () => new AbortController().signal

test("paging works when the transport arrives after the controls, and after a task and transport switch", async () => {
  const { fixture, older, native, api, values, press } = await setup()
  const others = land(fixture, otherID, 80, 5_000)
  await Bun.sleep(20)
  expect(values()).toEqual([])
  api.connect(native.client as never, signal())
  await until("first window", () => values()[0] === older[0])
  expect(values()).toHaveLength(50)
  press("Actual integration", "ArrowDown")
  await until("second window", () => values()[0] === older[49])
  expect(values()).toHaveLength(50)

  api.setTaskID(otherID)
  await until("other task", () => values()[0] === others[0])
  press("Actual integration", "ArrowDown")
  await until("other task pages", () => values()[0] === others[30])
  expect(native.streams.size).toBe(1)

  api.setTaskID(fixture.taskID)
  await until("back to the first task", () => values()[0] === older[0])
  api.connect(native.client as never, signal())
  await until("one stream after the transport switch", () => native.streams.size === 1)
  await until("reopened window", () => values()[0] === older[0])
  press("Actual integration", "ArrowDown")
  await until("pages on the new transport", () => values()[0] === older[49])
  press("Actual integration", "ArrowUp")
  await until("pages back", () => values()[0] === older[0])
})

test("a reviewed baseline beyond the first window is located and its later head chosen by pointer", async () => {
  const { landed, reviewed, native, api, values, select } = await setup()
  api.connect(native.client as never, signal())
  await until("first window", () => values().length === 50)
  expect(values()).not.toContain(landed.baseRecord.id)
  api.setRequest({ mode: "since", baseComparisonID: reviewed.comparisonID })
  const option = `integration:${landed.headRecord.id}`
  await until("landed head offered", () => values("Newer revision").includes(option))
  expect(values()).toHaveLength(50)
  const list = select("Newer revision")
  list.value = option
  list.dispatchEvent(new dom.Event("change", { bubbles: true }))
  await until("head applied", () => api.request().headComparisonID !== undefined || !!api.notice())
  expect(api.notice()).toBeUndefined()
  expect(api.request()).toEqual({
    mode: "since",
    baseComparisonID: reviewed.comparisonID,
    headComparisonID: landed.head.comparison.identity.comparisonID,
  })
})

test("a landed head beyond the baseline's window is reached by wheel or by key", async () => {
  for (const way of ["wheel", "key"] as const) {
    const { fixture, landed, reviewed, native, api, values, press, wheel } = await setup()
    land(fixture, fixture.taskID, 90, 2_000)
    fixture.repository.atomic((db) =>
      db
        .query(
          `UPDATE code_review_integrations SET created_at=9000,
             integration_json=json_set(integration_json,'$.createdAt',9000) WHERE integration_id=?`,
        )
        .run(landed.headRecord.id),
    )
    api.connect(native.client as never, signal())
    await until("first window", () => values().length === 50)
    api.setRequest({ mode: "since", baseComparisonID: reviewed.comparisonID })
    await until("baseline located", () => values()[0] === landed.baseRecord.id)
    const option = `integration:${landed.headRecord.id}`
    expect(values("Newer revision")).not.toContain(option)
    for (let window = 0; window < 4 && !values("Newer revision").includes(option); window++) {
      const first = values()[0]
      if (way === "wheel") wheel("Newer revision", 40)
      else press("Newer revision", "ArrowDown")
      await until(
        "the window moves",
        () => values()[0] !== first || values().includes(landed.headRecord.id),
      )
      await Bun.sleep(60)
    }
    await until("head reached", () => values("Newer revision").includes(option))
    expect(values().length).toBeLessThanOrEqual(50)
    // Paging back stays where the reader went; the baseline is not located again.
    press("Actual integration", "ArrowUp")
    await until("pages back", () => !values().includes(landed.headRecord.id))
    await Bun.sleep(60)
    expect(values()).not.toContain(landed.headRecord.id)
  }
})

test("new landings and canonical target changes appear without reopening; selections stay pinned", async () => {
  const { fixture, landed, native, api, values, press, written, select, reviewed } = await setup()
  const others = land(fixture, otherID, 2, 5_000)
  api.connect(native.client as never, signal())
  api.setTaskID(otherID)
  await until("short history", () => values().length === 2)
  const list = select("Actual integration")
  list.value = others[1]!
  list.dispatchEvent(new dom.Event("change", { bubbles: true }))
  expect(api.integrationID()).toBe(others[1]!)
  const [added] = land(fixture, otherID, 1, 6_000)
  written("task_events")
  await until("untargeted landing", () => values().includes(added!))
  expect(values()).toEqual([...others, added!])
  expect(api.integrationID()).toBe(others[1]!)

  api.setTaskID(fixture.taskID)
  api.setRequest({ mode: "since", baseComparisonID: reviewed.comparisonID })
  const head = `integration:${landed.headRecord.id}`
  await until("head", () => values("Newer revision").includes(head))
  const label = () =>
    [...select("Newer revision").querySelectorAll("option")].find((o) => o.value === head)
      ?.textContent
  expect(label()).toContain("PR #42")
  fixture.repository.atomic((db) =>
    new CodeReviewIntegrationTargetStore(fixture.repository).createOrExtendIn(db, {
      projectID: "project",
      taskIDs: landed.baseRecord.target!.taskIDs,
      branch: "feature/changes",
      baseBranch: "main",
      baseRevision: fixture.base,
      expectedHead: fixture.second,
      currentHead: fixture.second,
      pullRequest: { id: "pr-99", number: 99, url: "https://example.invalid/pull/99", title: null },
    }),
  )
  written("code_review_integration_targets")
  await until("live pull request", () => label()?.includes("PR #99") ?? false)

  // A wrong-target and an uncertain landing arrive: neither becomes a Since head.
  const bad = [
    {
      ...landed.headRecord,
      id: "77777777-7777-4777-8777-777777777777",
      createdAt: 1_002,
      lineage: "uncertain",
    },
    {
      ...landed.headRecord,
      id: "88888888-8888-4888-8888-888888888888",
      createdAt: 1_003,
      target: { ...landed.headRecord.target!, id: "55555555-5555-4555-8555-555555555555" },
    },
  ].map((value) => CodeReviewIntegrationSchema.parse(value))
  fixture.repository.atomic((db) => {
    for (const entry of bad)
      db.query(
        `INSERT INTO code_review_integrations
           (project_directory,integration_id,target_id,task_id,created_at,integration_json) VALUES(?,?,?,?,?,?)`,
      ).run(
        fixture.projectDirectory,
        entry.id,
        null,
        entry.taskID,
        entry.createdAt,
        JSON.stringify(entry),
      )
  })
  written("code_review_integrations")
  press("Actual integration", "ArrowDown")
  await until("bad landings listed", () => bad.every((entry) => values().includes(entry.id)))
  await Bun.sleep(80)
  for (const entry of bad) expect(values("Newer revision")).not.toContain(`integration:${entry.id}`)
  expect(values("Newer revision")).toContain(head)
})

test("a late response after a task switch, an abort, and disposal leave no rows and no open stream", async () => {
  const { fixture, older, native, api, values, dispose, press } = await setup()
  const others = land(fixture, otherID, 3, 5_000)
  const gate = Promise.withResolvers<void>()
  let held = 0
  const rpc = native.client.rpc.bind(native.client)
  const slow = {
    rpc(contract: unknown) {
      const methods = rpc(contract) as Record<string, (input: never) => Promise<unknown>>
      if (!("slide" in methods)) return methods
      return {
        ...methods,
        open: async (input: never) => {
          const frame = await methods.open!(input)
          if ((input as { filter: { taskID: string } }).filter.taskID === fixture.taskID) {
            held++
            await gate.promise
          }
          return frame
        },
      }
    },
  }
  api.connect(slow as never, signal())
  await until("slow open", () => held === 1)
  api.setTaskID(otherID)
  await until("other task", () => values().length === 3)
  gate.resolve()
  await Bun.sleep(60)
  expect(values()).toEqual(others)
  await until("late stream retired", () => native.streams.size === 1)

  const controller = new AbortController()
  api.connect(native.client as never, controller.signal)
  api.setTaskID(fixture.taskID)
  await until("first task", () => values()[0] === older[0])
  controller.abort()
  press("Actual integration", "ArrowDown")
  await Bun.sleep(60)
  expect(values()[0]).toBe(older[0])

  api.connect(native.client as never, signal())
  await until("reconnected", () => values()[0] === older[0])
  press("Actual integration", "ArrowDown")
  await until("pages after reconnect", () => values()[0] === older[49])
  dispose()
  await until("closed", () => native.streams.size === 0)
})

test("a stream the server lost reopens at the reader's window", async () => {
  const { older, native, api, values, press, written } = await setup()
  const opened: string[] = []
  const rpc = native.client.rpc.bind(native.client)
  const client = {
    rpc(contract: unknown) {
      const methods = rpc(contract) as Record<string, (input: never) => Promise<unknown>>
      if (!("slide" in methods)) return methods
      return {
        ...methods,
        open: async (input: never) => {
          const frame = await methods.open!(input)
          opened.push((input as { stream: string }).stream)
          return frame
        },
      }
    },
  }
  api.connect(client as never, signal())
  await until("first window", () => values()[0] === older[0])
  press("Actual integration", "ArrowDown")
  await until("second window", () => values()[0] === older[49])
  native.streams.close({ stream: opened.at(-1)! })
  press("Actual integration", "ArrowDown")
  await until("reopened", () => opened.length === 2)
  await until("same window", () => values()[0] === older[49])
  press("Actual integration", "ArrowDown")
  await until("pages on", () => values()[0] !== older[49])
  written("task_events")
  expect(values().length).toBe(50)
  expect(api.error()).toBeUndefined()
})
