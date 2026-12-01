import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { build } from "vite"
import solid from "vite-plugin-solid"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { openFixture, insertTask } from "../../src/tasks/schedule/fixture.ts"
import { TaskRepository } from "../../src/storage.ts"
import { TaskScheduleOwner } from "../../src/tasks/schedule/owner.ts"
import { ensureHostSessionStateSchema } from "../../src/host-sessions/state.ts"
import { registerProject } from "../../src/project-key.ts"
import { resolveOperatorScope } from "../../src/projects/operator-access.ts"
import { createStreamsService } from "../../src/streams/rpc.ts"
import { readerPool } from "../../src/streams/pool.ts"
import { Streams } from "../../src/streams/contract.ts"
import { Tasks } from "../../src/tasks/contract.ts"
import { AutomataStore } from "../../src/automata/store.ts"
import { config } from "../../src/automata/automata.fixture.ts"
import { installAutomataSchema } from "../../src/automata/schema.ts"
import { installTasksLayout } from "../observation-panels/virtual-layout.ts"
import "../../src/streams/sources/index.ts"
import type * as Launcher from "./launcher-entry.tsx"

const waiting = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener("abort", () => resolve(), { once: true })
  })

async function until(label: string, check: () => boolean) {
  for (let n = 0; n < 500; n++) {
    if (check()) return
    await Bun.sleep(10)
  }
  throw new Error(`Dashboard did not reach: ${label}`)
}

test("dashboard.open negotiates a loaded endpoint, mounts live tabs, and restores choices after setup", async () => {
  const dom = new Window({ url: "https://dashboard.localhost" })
  const names = [
    "window",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLButtonElement",
    "HTMLDivElement",
    "HTMLDetailsElement",
    "SVGElement",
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
  ]
  const previous = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  )
  for (const name of names)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: (dom as unknown as Record<string, unknown>)[name],
    })
  const uninstall = installTasksLayout(dom, {
    viewportHeight: 320,
    headHeight: 0,
    itemHeights: { task: 32, loader: 32 },
  })
  const fixture = openFixture("/dashboard/selected-endpoint")
  const directory = fixture.repository.projectDirectory
  const repository = fixture.repository
  const taskOwner = new TaskRepository(repository.path, "/dashboard/task-owner")
  const loaded = () => [directory, taskOwner.projectDirectory]
  const owner = new TaskScheduleOwner(repository)
  const pool = readerPool(repository.path, { workers: 1 })
  const bundle = await mkdtemp(join(tmpdir(), "lz-dashboard-launcher-"))
  let launcher: ReturnType<typeof Launcher.mountLauncher> | undefined
  const actual = new Map<string, string>()
  const subscriptions = new Set<AbortSignal>()
  const seen = new Set<string>()
  const negotiation: string[] = []
  const starts: Array<{ location?: { directory: string }; input: unknown }> = []
  let observationDirectory = directory
  const callsAfterShutdown: string[] = []
  let observationRetired = false
  const assertEndpoint = (options: { location?: { directory: string } }) => {
    if (observationRetired && options.location?.directory === directory)
      callsAfterShutdown.push(directory)
    expect(options.location?.directory).toBe(observationDirectory)
  }
  ensureHostSessionStateSchema(repository)
  const service = createStreamsService({
    changed: () => {},
    pool,
    context: {
      projectID: "dashboard",
      projectDirectory: directory,
      projectIds: (id) => [id],
      read: (run) => repository.read(run),
      assertRead: async () => {
        throw new Error("No native session permission")
      },
    },
    resolveOperatorScope: (target) => resolveOperatorScope(repository, target, loaded),
  })
  type Options = Parameters<typeof assertEndpoint>[0]
  const rpc = {
    operatorScope: (
      input: { target: Parameters<typeof service.operatorScope>[0] },
      options: Options,
    ) => {
      negotiation.push(options.location?.directory ?? "default")
      if (observationRetired && options.location?.directory === directory)
        callsAfterShutdown.push(directory)
      if (options.location?.directory !== observationDirectory)
        throw new Error("Not a LAZERS endpoint")
      return service.operatorScope(input.target)
    },
    openOperator: (
      input: Parameters<typeof service.openOperator>[0] & {
        target: Parameters<typeof service.openOperator>[1]
      },
      options: Options,
    ) => {
      assertEndpoint(options)
      const { target, ...request } = input
      actual.set(request.stream, request.source)
      seen.add(request.source)
      return service.openOperator(request, target)
    },
    slide: (input: Parameters<typeof service.slide>[0], options: Options) => {
      assertEndpoint(options)
      return service.slide(input)
    },
    seek: (input: Parameters<typeof service.seek>[0], options: Options) => {
      assertEndpoint(options)
      return service.seek(input)
    },
    read: (input: Parameters<typeof service.read>[0], options: Options) => {
      assertEndpoint(options)
      return service.read(input)
    },
    touch: (input: Parameters<typeof service.touch>[0], options: Options) => {
      assertEndpoint(options)
      return service.touch(input)
    },
    close: (input: Parameters<typeof service.close>[0], options: Options) => {
      assertEndpoint(options)
      actual.delete(input.stream)
      return service.close(input)
    },
    events: {
      subscribe: async function* (_name: string, { signal }: { signal: AbortSignal }) {
        // Native plugin RPC events subscribe on the selected server, not at a location.
        subscriptions.add(signal)
        try {
          await waiting(signal)
        } finally {
          subscriptions.delete(signal)
        }
      },
    },
  }
  const client = {
    rpc: (contract: { id: string }) => {
      if (contract.id === Streams.id) return rpc
      if (contract.id === Tasks.id)
        return {
          startOperator: async (input: unknown, options: Options) => {
            starts.push({ location: options.location, input })
            return { status: "existing", planID: crypto.randomUUID(), state: "running" }
          },
        }
      return {}
    },
    debug: {
      location: {
        list: async () => [
          { directory: "/not-lazers" },
          ...loaded().map((directory) => ({ directory })),
        ],
      },
    },
    project: {
      list: async () => [
        { id: "native-endpoint", canonical: directory },
        { id: "native-task-owner", canonical: taskOwner.projectDirectory },
      ],
    },
    session: {
      get: async () => ({ location: { directory: taskOwner.projectDirectory } }),
    },
    event: {
      subscribe: async function* ({ signal }: { signal: AbortSignal }) {
        await waiting(signal)
      },
    },
  }
  try {
    const origin = await registerProject(repository, { directory, opencodeProjectID: "dashboard" })
    const project = await registerProject(taskOwner, {
      directory: taskOwner.projectDirectory,
      opencodeProjectID: "task-owner",
    })
    const task = insertTask(taskOwner, "Live launch task from stored projection")
    installAutomataSchema(repository)
    const automata = new AutomataStore(repository)
    const id = crypto.randomUUID()
    const now = Date.now()
    automata.save({
      id,
      expectedRevision: 0,
      config: config({ name: "Cross-project watch" }),
      now,
      projectID: "dashboard",
    })
    const run = automata.claimManual({ id, requestID: crypto.randomUUID(), now })
    if (!("run" in run)) throw new Error("Expected the first run")
    repository.atomic((db) =>
      db.run("INSERT INTO automata_links(run_id,kind,target_id,created_at) VALUES(?,'task',?,?)", [
        run.run.id,
        task,
        now,
      ]),
    )
    owner.start()
    await until("schedule projection", () =>
      repository.read(
        (db) =>
          db
            .query<{ n: number }, []>("SELECT COUNT(*) n FROM task_schedule_state WHERE ready=1")
            .get()!.n === 2,
      ),
    )
    await build({
      configFile: false,
      logLevel: "silent",
      plugins: [solid()],
      define: { __LAZERS_RADAR_WORKER_SOURCE__: '""' },
      resolve: { conditions: ["browser", "development", "module"] },
      build: {
        outDir: bundle,
        minify: false,
        lib: {
          entry: fileURLToPath(new URL("./launcher-entry.tsx", import.meta.url)),
          formats: ["es"],
          fileName: "entry",
        },
        rolldownOptions: { output: { codeSplitting: false } },
      },
    })
    const entry = (await import(pathToFileURL(join(bundle, "entry.js")).href)) as typeof Launcher
    const container = dom.document.createElement("main") as unknown as HTMLElement
    dom.document.body.append(container as never)
    const named = (text: string) =>
      [...container.querySelectorAll("button")].find((button) => button.textContent === text)
    const collapse = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Collapse details"]')
    const split = () =>
      container.querySelector<HTMLElement>(
        '[role="separator"][aria-label="Resize dashboard panes"]',
      )
    launcher = entry.mountLauncher(container, client as never)
    launcher.open()
    await until("stored task rendered", () =>
      Boolean(container.querySelector(`[data-task-id="${task}"]`)),
    )
    expect(container.textContent).toContain("Live launch task from stored projection")
    expect(container.textContent).not.toContain("Sample data")
    expect(negotiation.slice(0, 2)).toEqual(["/not-lazers", directory])
    expect(subscriptions.size).toBeGreaterThan(0)
    const start = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Start "]')
    await until("operator start available", () => start()?.disabled === false)
    start()!.click()
    await until("task start routed to its owner", () => starts.length === 1)
    expect(starts[0]).toMatchObject({
      location: { directory: taskOwner.projectDirectory },
      input: { taskID: task, target: { directory: taskOwner.projectDirectory } },
    })
    await until("fresh Radar with expanded Flow", () => Boolean(collapse()))
    collapse()!.click()
    split()!.dispatchEvent(
      new dom.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }) as never,
    )
    expect(split()?.getAttribute("aria-valuenow")).not.toBe("55")
    const savedSplit = split()?.getAttribute("aria-valuenow")
    named("Automata")!.click()
    await until("Automata uses operator streams", () =>
      [...seen].some((source) => source.startsWith("automata.")),
    )
    await until(
      "Tasks suspends outside its tab",
      () => ![...actual.values()].includes("tasks.schedule"),
    )
    named("Models")!.click()
    await until("Models uses operator streams", () =>
      [...seen].some((source) => source.startsWith("models.")),
    )
    const saved = launcher.dashboardState()
    const savedTasks = launcher.taskState()
    launcher.dispose()
    await until(
      "dialog leases and event subscriptions retired",
      () => actual.size === 0 && subscriptions.size === 0,
    )
    launcher = entry.mountLauncher(
      container,
      client as never,
      saved,
      savedTasks,
      taskOwner.projectDirectory,
    )
    launcher.open()
    await until(
      "restored Models tab",
      () => named("Models")?.getAttribute("aria-pressed") === "true",
    )
    expect(split()?.getAttribute("aria-valuenow")).toBe(savedSplit)
    expect(collapse()).toBeNull()
    expect(container.querySelector('button[aria-label="Expand details"]')).not.toBeNull()
    const scopePicker = container.querySelectorAll<HTMLSelectElement>(
      ".lazers-dashboard-toolbar select",
    )[1]!
    scopePicker.value = origin.key
    scopePicker.dispatchEvent(new dom.Event("change", { bubbles: true }) as never)
    await until(
      "another scope has separate choices",
      () => named("Tasks")?.getAttribute("aria-pressed") === "true",
    )
    named("Automata")!.click()
    const watch = () =>
      [...container.querySelectorAll<HTMLButtonElement>(".lz-automata-row")].find((button) =>
        button.textContent?.includes("Cross-project watch"),
      )
    await until("Automata in the originating project", () => Boolean(watch()))
    watch()!.click()
    const runRow = () => container.querySelector<HTMLButtonElement>(".lz-automata-run")
    await until("Automata run listed", () => Boolean(runRow()))
    if (runRow()!.getAttribute("aria-expanded") !== "true") runRow()!.click()
    const link = () =>
      [...container.querySelectorAll<HTMLButtonElement>(".lazers-kit-row")].find((button) =>
        button.textContent?.includes("Live launch task from stored projection"),
      )
    await until("produced task in a different project", () => Boolean(link()))
    link()!.click()
    await until("scoped task present", () =>
      Boolean(container.querySelector(`[data-task-id="${task}"][aria-selected="true"]`)),
    )
    expect(scopePicker.value).toBe(project.key)
    container.querySelector<HTMLButtonElement>('button[aria-label="Show details"]')?.click()
    const more = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="More task actions"]')
    await until(
      "task inspector ready",
      () => Boolean(more()) && Boolean(container.querySelector(".lazers-tasks-title")),
    )
    more()!.click()
    const trajectory = () =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
        (button) => button.textContent === "Open in Trajectory",
      )
    await until("native Trajectory reveal available", () => Boolean(trajectory()))
    trajectory()!.click()
    await until("native Trajectory opened after session routing", () =>
      launcher!.invocations.some((entry) => Array.isArray(entry) && entry[0] === "trajectory"),
    )
    expect(launcher.invocations).toContainEqual([
      "trajectory",
      expect.objectContaining({
        taskID: task,
        projectID: "native-task-owner",
        projectDirectory: taskOwner.projectDirectory,
      }),
    ])
    await until("native reveal closes dashboard leases", () => actual.size === 0)
    const scopedState = launcher.dashboardState()
    const scopedTasks = launcher.taskState()
    launcher.dispose()
    launcher = entry.mountLauncher(
      container,
      client as never,
      scopedState,
      scopedTasks,
      taskOwner.projectDirectory,
    )
    launcher.open()
    await until("reopened project scope negotiated", () =>
      Boolean(container.querySelector(`[data-task-id="${task}"]`)),
    )
    expect({
      stored: JSON.parse(launcher.dashboardState()).scope,
      picker: container.querySelectorAll<HTMLSelectElement>(".lazers-dashboard-toolbar select")[1]
        ?.outerHTML,
      value: container.querySelectorAll<HTMLSelectElement>(".lazers-dashboard-toolbar select")[1]
        ?.value,
    }).toMatchObject({ value: project.key })
    const reopenedScope = container.querySelectorAll<HTMLSelectElement>(
      ".lazers-dashboard-toolbar select",
    )[1]!
    reopenedScope.value = ""
    reopenedScope.dispatchEvent(new dom.Event("change", { bubbles: true }) as never)
    await until(
      "all-project tab choice restored",
      () => named("Models")?.getAttribute("aria-pressed") === "true",
    )
    await until("active leases on the endpoint to retire", () => actual.size > 0)
    // Shutdown closes its service; the native inventory can still briefly contain the path.
    for (const stream of actual.keys()) service.close({ stream })
    actual.clear()
    observationRetired = true
    observationDirectory = taskOwner.projectDirectory
    launcher.locationShutdown(directory)
    await until(
      "Dashboard moved its streams to the other loaded endpoint",
      () => actual.size > 0 && negotiation.at(-1) === observationDirectory,
    )
    expect(callsAfterShutdown).toEqual([])
    launcher.close()
    await until("second close retires all leases", () => actual.size === 0)
  } finally {
    launcher?.dispose()
    service.dispose()
    await pool.close()
    owner.close()
    taskOwner.close()
    fixture.close()
    uninstall()
    await rm(bundle, { recursive: true, force: true })
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await dom.happyDOM.close()
  }
})
