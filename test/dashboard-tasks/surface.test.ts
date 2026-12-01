import { afterAll, expect, test } from "bun:test"
import { Window } from "happy-dom"
import { build } from "vite"
import solid from "vite-plugin-solid"
import { fileURLToPath, pathToFileURL } from "node:url"
import { join } from "node:path"
import { rm } from "node:fs/promises"
import { TaskRepository } from "../../src/storage.ts"
import { RunnerStore } from "../../src/runner/store.ts"
import { openFixture, insertTask, submitPlan } from "../../src/tasks/schedule/fixture.ts"
import { TaskScheduleOwner } from "../../src/tasks/schedule/owner.ts"
import { ensureHostSessionStateSchema } from "../../src/host-sessions/state.ts"
import { registerProject } from "../../src/project-key.ts"
import { resolveOperatorScope } from "../../src/projects/operator-access.ts"
import { createStreamsService } from "../../src/streams/rpc.ts"
import { readerPool } from "../../src/streams/pool.ts"
import { Streams } from "../../src/streams/contract.ts"
import { installTasksLayout } from "../observation-panels/virtual-layout.ts"
import "../../src/streams/sources/index.ts"

const output = fileURLToPath(
  new URL(`../../node_modules/.cache/dashboard-tasks-${crypto.randomUUID()}`, import.meta.url),
)
const until = async (predicate: () => boolean) => {
  for (let n = 0; n < 1000; n++) {
    if (predicate()) return
    await Bun.sleep(5)
  }
  throw new Error(`Timed out: ${predicate}`)
}
afterAll(() => rm(output, { recursive: true, force: true }))

test("sessionless Dashboard mounts complete Tasks against globally ordered real projections", async () => {
  const dom = new Window({ url: "https://dashboard.localhost" })
  const globals = [
    "window",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLButtonElement",
    "HTMLDivElement",
    "HTMLDetailsElement",
    "Document",
    "DocumentFragment",
    "Text",
    "Event",
    "MouseEvent",
    "KeyboardEvent",
    "PointerEvent",
    "MutationObserver",
    "customElements",
    "navigator",
    "location",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ] as const
  const previous = new Map(
    globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  )
  for (const key of globals)
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: (dom as unknown as Record<string, unknown>)[key],
    })
  const uninstall = installTasksLayout(dom, {
    viewportHeight: 320,
    headHeight: 0,
    itemHeights: { task: 32, loader: 32 },
  })
  const f = openFixture("/dashboard/a")
  const b = new TaskRepository(f.repository.path, "/dashboard/b")
  const runnerB = new RunnerStore(b)
  ensureHostSessionStateSchema(f.repository)
  const projects = [
    await registerProject(f.repository, {
      directory: f.repository.projectDirectory,
      opencodeProjectID: "a",
    }),
    await registerProject(b, { directory: b.projectDirectory, opencodeProjectID: "b" }),
  ]
  const owners = [new TaskScheduleOwner(f.repository), new TaskScheduleOwner(b)]
  const pool = readerPool(f.repository.path, { workers: 1 })
  const scope = () =>
    resolveOperatorScope(f.repository, { kind: "all" }, () => [
      f.repository.projectDirectory,
      b.projectDirectory,
    ])
  const service = createStreamsService({
    changed: () => {},
    pool,
    context: {
      projectID: "global",
      projectDirectory: f.repository.projectDirectory,
      projectIds: (id) => [id],
      read: (run) => f.repository.read(run),
      assertRead: async () => {
        throw new Error("Dashboard must not borrow session permission")
      },
    },
    resolveOperatorScope: (target) =>
      resolveOperatorScope(f.repository, target, () => [
        f.repository.projectDirectory,
        b.projectDirectory,
      ]),
  })
  let mounted: ReturnType<(typeof import("./dom-entry.tsx"))["mount"]> | undefined
  type StartRequest = { taskID: string; target: { directory: string }; source?: unknown }
  const starts: StartRequest[] = []
  const pausedStarts = new Map<string, () => void>()
  let deferStarts = false
  let beforeDetail: (task: unknown) => Promise<void> = async () => {}
  const opens: Array<{ source: string; filter: Record<string, unknown>; window: number }> = []
  const closed: string[] = []
  const expectObservationOwner = (options: { location?: { directory: string } }) => {
    expect(options.location?.directory).toBe(f.repository.projectDirectory)
  }
  const streamRPC = {
    openOperator: async (
      input: Parameters<typeof service.openOperator>[0] & {
        target: Parameters<typeof service.openOperator>[1]
      },
      options: Parameters<typeof expectObservationOwner>[0],
    ) => {
      expectObservationOwner(options)
      const { target, ...request } = input
      opens.push(request as never)
      if (request.source === "tasks.detail")
        await beforeDetail((request.filter as { task?: unknown }).task)
      return service.openOperator(request, target)
    },
    operatorScope: async (input: { target: Parameters<typeof service.operatorScope>[0] }) =>
      service.operatorScope(input.target),
    slide: (input: Parameters<typeof service.slide>[0]) => service.slide(input),
    seek: (input: Parameters<typeof service.seek>[0]) => service.seek(input),
    read: (input: Parameters<typeof service.read>[0]) => service.read(input),
    touch: (input: Parameters<typeof service.touch>[0]) => service.touch(input),
    close: (
      input: Parameters<typeof service.close>[0],
      options: Parameters<typeof expectObservationOwner>[0],
    ) => {
      expectObservationOwner(options)
      closed.push(input.stream)
      return service.close(input)
    },
    events: {
      subscribe: (_name: string, { signal }: { signal: AbortSignal }) =>
        (async function* () {
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          )
        })(),
    },
  }
  const client = {
    rpc: (contract: { id: string }) =>
      contract.id === Streams.id
        ? streamRPC
        : {
            startOperator: async (input: StartRequest) => {
              starts.push(input)
              if (deferStarts)
                await new Promise<void>((resolve) => pausedStarts.set(input.taskID, resolve))
              return input.source
                ? { status: "existing", planID: crypto.randomUUID(), state: "running" }
                : {
                    status: "source_required",
                    reason: "Choose the recorded task's source",
                    choices: ["root", "branch"].map((kind) => ({
                      kind,
                      directory: input.target.directory,
                      branch: "feature",
                      head: "a".repeat(40),
                    })),
                  }
            },
          },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) =>
        (async function* () {
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          )
        })(),
    },
  }
  try {
    const first = insertTask(b, "B high priority")
    const second = insertTask(b, "B depends on first")
    submitPlan({ reads: { repository: b, runner: runnerB } }, "b-priority", [first, second], {
      priority: 1,
      dependencies: [[first, second]],
    })
    for (let n = 0; n < 95; n++) insertTask(f.repository, `A task ${n}`)
    for (const owner of owners) owner.start()
    await until(
      () =>
        f.repository.read(
          (db) =>
            db
              .query<{ n: number }, []>("SELECT COUNT(*) n FROM task_schedule_state WHERE ready=1")
              .get()!.n,
        ) === 2,
    )
    await build({
      configFile: false,
      logLevel: "silent",
      plugins: [solid()],
      resolve: { conditions: ["browser", "development", "module"] },
      build: {
        outDir: output,
        emptyOutDir: true,
        minify: false,
        lib: {
          entry: fileURLToPath(new URL("./dom-entry.tsx", import.meta.url)),
          formats: ["es"],
          fileName: "fixture",
        },
        rolldownOptions: { output: { codeSplitting: false } },
      },
    })
    const host = (await import(
      pathToFileURL(join(output, "fixture.js")).href
    )) as typeof import("./dom-entry.tsx")
    const container = (dom.document as unknown as Document).createElement("main")
    container.ownerDocument.body.append(container)
    mounted = host.mount({
      client: client as never,
      scope: scope(),
      observationDirectory: f.repository.projectDirectory,
      container: container as unknown as HTMLElement,
    })
    const rows = () => [
      ...container.querySelectorAll<HTMLElement>("[role=treeitem][data-depth='0']"),
    ]
    await until(() => rows().length > 0)
    expect(rows()[0]!.dataset.taskId).toBe(first)
    expect(container.querySelector(".lazers-tasks-scope")).toBeNull()
    expect(opens.every((open) => !("sessionID" in open.filter) && !open.filter.scope)).toBe(true)
    // A single global keyset window, not first pages merged by project.
    const schedule = opens.filter((open) => open.source === "tasks.schedule")
    expect(schedule.length).toBeGreaterThan(0)
    expect(schedule.every((open) => open.window < 97)).toBe(true)
    rows()[0]!.click()
    const detailButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show details"]',
    )
    detailButton?.click()
    await until(() => Boolean(container.querySelector(".lazers-tasks-title")))
    expect(container.textContent).toContain("B high priority")
    const start = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Start",
    )
    expect(start).toBeDefined()
    start!.click()
    await until(() => Boolean(mounted!.binding.sourceChoice?.pending()))
    expect(starts[0]!.target.directory).toBe(b.projectDirectory)
    expect(container.textContent).toContain("Create new branch")
    mounted.binding.sourceChoice!.cancel()
    await until(() => !mounted!.binding.sourceChoice?.pending())
    expect(starts).toHaveLength(1)
    const startButton = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label^="Start "]')
    const other = rows().find((row) => row.dataset.taskId !== first)!.dataset.taskId!
    deferStarts = true
    await until(() => startButton()?.disabled === false)
    startButton()!.click()
    await until(() => pausedStarts.has(first))
    let releaseDetail!: () => void
    const held = new Promise<void>((resolve) => (releaseDetail = resolve))
    beforeDetail = (task) => (task === other ? held : Promise.resolve())
    rows()
      .find((row) => row.dataset.taskId === other)!
      .click()
    await until(() => startButton()?.disabled === true)
    expect(startButton()?.getAttribute("aria-label")).toContain("B high priority")
    startButton()!.click()
    expect(starts).toHaveLength(2)
    releaseDetail()
    await until(() => startButton()?.disabled === false)
    startButton()!.click()
    await until(() => pausedStarts.has(other))
    pausedStarts.get(other)!()
    await until(() => mounted!.binding.sourceChoice?.pending()?.taskID === other)
    pausedStarts.get(first)!()
    await Bun.sleep(0)
    expect(mounted.binding.sourceChoice?.pending()?.taskID).toBe(other)
    mounted.binding.sourceChoice!.cancel()
    await until(() => startButton()?.disabled === false)
    expect(starts).toHaveLength(3)
    mounted.setVisible(false)
    await until(() => closed.length > 0)
    const selected = resolveOperatorScope(
      f.repository,
      { kind: "project", key: projects[0]!.key },
      () => [f.repository.projectDirectory, b.projectDirectory],
    )
    mounted.setScope(selected)
    mounted.setVisible(true)
    await until(() => rows().length > 0 && rows().every((row) => row.dataset.taskId !== first))
    expect(starts).toHaveLength(3)
  } finally {
    mounted?.dispose()
    service.dispose()
    await pool.close()
    for (const owner of owners) owner.close()
    b.close()
    f.close()
    uninstall()
    dom.happyDOM.abort()
    for (const key of globals) {
      const old = previous.get(key)
      if (old) Object.defineProperty(globalThis, key, old)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})
