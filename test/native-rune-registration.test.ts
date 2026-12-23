import { planMarkdownLink } from "../src/planning/links.ts"
import hero from "../website/demo/stories/hero.ts"
import { nativeRead } from "../website/demo/src/panels/tasks-answers.ts"
import trajectory from "../website/demo/stories/trajectory.ts"
import { fixture } from "../website/demo/src/panels/trajectory-rune.ts"
import { TaskStateFilter } from "../src/tasks/state-filter.ts"
import { taskStateLabel } from "../src/tasks/state-selection.ts"
import { PROGRESS_STEPS } from "../src/tasks/task-progress.ts"
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { runInNewContext } from "node:vm"

type Node = {
  source?: string
  onChange?: (event: { value: string }) => void
  key?: string
  text?: string
  selected?: boolean
  onPress?: () => unknown
}
type Panel = { id: string; render(view: unknown, props: unknown): unknown }
type Request = {
  limit?: number
  sessionID: string
  states?: string[]
  planningID?: string
  taskID?: string
  after?: string
  scope?: string
}
type Read = (method: string, input: Request) => unknown

// Execute the packaged entry and its actual CommonJS children. Only Desktop owns these services.
function desktop(
  read: Read = () => undefined,
  root = new URL("../desktop/rune/", import.meta.url),
) {
  type Handler = {
    match(link: { href: string }): boolean
    exists(link: { href: string }): boolean
    open(link: { href: string; sessionId?: string }): void
  }
  const links = new Map<string, Handler>()
  const panels = new Map<string, Panel>()
  const settings = new Map<string, Panel>()
  const slots = new Map<string, string>()
  const slotViews = new Map<string, Panel>()
  const focused: string[] = []
  const opened: string[] = []
  const files: string[][] = []
  const nodes = new Map<string, Node>()
  const pending: (() => void)[] = []
  const abort = new AbortController()
  const session = { id: "session", serverId: "local", directory: "/project" }
  let choice = ""
  const signal = () => {
    const listeners: ((event: unknown) => void)[] = []
    return {
      Connect(fn: (event: unknown) => void) {
        listeners.push(fn)
        return { Disconnect() {} }
      },
      Fire(event?: unknown) {
        for (const fn of listeners) fn(event)
      },
      Version: () => 1,
    }
  }
  const store = (_key: string, value: unknown) => ({
    Get: () => value,
    Version: () => 1,
    Changed: signal(),
  })
  const routed = signal()
  const events = new Map<string, ReturnType<typeof signal>>()
  const ctx = {
    services: {
      I18n: { Date: () => "Today" },
      Workspace: { OpenFile: (session: string, path: string) => files.push([session, path]) },
      Contracts: {
        Use() {
          throw Error("reserved for built-in plugins")
        },
      },
      Server: {
        Connected: signal(),
        CanWrite: () => true,
        OnEvent(name: string) {
          if (!events.has(name)) events.set(name, signal())
          return events.get(name)
        },
        async RpcAsync(_contract: string, method: string, input: Request) {
          const output = await read(method, input)
          if (output instanceof Error) return { ok: false, error: output.message }
          return { ok: true, json: { output } }
        },
      },
      Sessions: {
        Open: () => [],
        RoutedChanged: routed,
        Changed: signal(),
        Routed: () => session,
        List: () => [],
      },
      Servers: { Changed: signal(), List: () => [] },
      Store: { Value: store, SessionValue: store },
      Windows: { ParentBounds: () => null },
      Layout: {
        Narrow: () => false,
        Focus: (key: string) => focused.push(key),
        OpenPanel: (id: string) => opened.push(id),
        PanelState: () => "selected",
      },
      Menu: { OpenAsync: async () => choice },
      Theme: { Changed: signal(), Resolve: () => "#ffffff" },
      Tabs: { Changed: signal(), List: () => [] },
      Shaders: {
        Load: (file: string) => readFileSync(new URL(file, root), "utf8"),
      },
    },
    CreateSignal: signal,
    CreateEditor: (text = "") => ({
      Changed: signal(),
      Version: () => 1,
      KeyPressed: signal(),
      Text: () => text,
    }),
    BindHotState() {},
    AddCommand() {},
    AddLinkHandler(handler: Handler & { id: string }) {
      links.set(handler.id, handler)
    },
    AddSettingsPage: (page: Panel) => settings.set(page.id, page),
    AddSlot: (slot: Panel & { at: string }) => {
      slots.set(slot.id, slot.at)
      slotViews.set(slot.id, slot)
    },
    AddPanel: (panel: Panel) => panels.set(panel.id, panel),
  }
  const task = {
    signal: abort.signal,
    wait: () => new Promise<void>((resolve) => pending.push(resolve)),
    defer: (fn: () => void) => pending.push(fn),
    delay: (seconds: number, fn: () => void) => {
      if (seconds < 1) pending.push(fn)
      return () => {}
    },
  }
  const ui = new Proxy(
    {},
    {
      get: () => (props: Node, children: unknown) => {
        if (typeof props === "string") nodes.set(props, { text: props })
        if (typeof props === "string" && (children as Node)?.key)
          nodes.set((children as Node).key!, { text: props })
        if (props?.key) nodes.set(props.key, props)
        if (props?.text) nodes.set(props.text, props)
        return { props, children }
      },
    },
  )
  const modules = new Map<string, unknown>()
  function require(id: string): unknown {
    if (id === "@opencode/ui") return ui
    if (id === "@opencode/plugin")
      return { defineWindow: (setup: (host: unknown) => void) => setup(ctx) }
    if (!/^\.\/[\w-]+$/.test(id)) throw Error(id)
    if (!modules.has(id)) {
      const module = { exports: {} }
      const path = new URL(id + ".js", root)
      runInNewContext(
        readFileSync(path, "utf8"),
        {
          module,
          require,
          task,
          console,
          AbortSignal,
          TextDecoder,
          atob,
          setTimeout: () => 1,
          clearTimeout: () => {},
        },
        { filename: path.pathname },
      )
      modules.set(id, module.exports)
    }
    return modules.get(id)
  }
  require("./init")
  let active = "tasks"
  function render(id = "tasks", width = 360) {
    active = id
    nodes.clear()
    const view = { Memo: (_id: string, _key: string, make: () => unknown) => make() }
    const panel = panels.get(id) ?? slotViews.get(id) ?? settings.get(id)!
    return panel.render(view, { active: true, sessionId: session.id, width, height: 600 })
  }
  async function flush() {
    for (let turn = 0; turn < 10; turn++) {
      for (const fn of pending.splice(0)) fn()
      await Bun.sleep(0)
      if (!pending.length) return
    }
    throw Error("UI did not settle")
  }
  return {
    panels,
    links,
    settings,
    slots,
    focused,
    opened,
    files,
    render,
    flush,
    nodes,
    events,
    routed,
    session,
    abort,
    async press(key: string, pick = "") {
      choice = pick
      await nodes.get(key)!.onPress!()
      await flush()
      render(active)
    },
  }
}

test("the public Rune host registers the complete Desktop window without built-in contracts", () => {
  const pkg = process.env.LAZERS_CANARY_PACKAGE
  const base = pkg ? pathToFileURL(pkg + "/") : new URL("../", import.meta.url)
  const manifest = JSON.parse(readFileSync(new URL("package.json", base), "utf8"))
  const exported = manifest.exports["./gui-experimental"]
  expect(exported).toBe("./desktop/rune/plugin.toml")
  const file = new URL(exported, base)
  const plugin = Bun.TOML.parse(readFileSync(file, "utf8"))
  expect(plugin).toMatchObject({ entry: "init.js" })
  const host = desktop(undefined, new URL(".", file))
  expect([...host.panels.keys()].sort()).toEqual([
    "models",
    "plan",
    "radar",
    "review",
    "tasks",
    "trajectory",
  ])
  expect([...host.settings.keys()].sort()).toEqual([
    "developer",
    "gambits",
    "lazers",
    "lazers-session-meters",
    "verification",
  ])
  expect(host.slots.get("dashboard-sidebar")).toBe("sidebar.section")
  expect(host.slots.get("dashboard-overlay")).toBe("window.overlay")
  for (const id of [...host.panels.keys(), ...host.settings.keys()])
    expect(host.render(id)).toBeTruthy()
})
test("Rune task links open only in the matching project", async () => {
  const host = desktop((method, input) =>
    method === "nativeDetail" && input.taskID === "LZ-7"
      ? { status: "found", project: { id: "proj" }, task: { id: "uuid" } }
      : { items: [], count: 0, next: null },
  )
  const links = host.links.get("lazers.tasks.native")!
  expect(links.exists({ href: ".lazers/tasks/70726f6a/LZ-0" })).toBe(false)
  expect(links.exists({ href: ".lazers/tasks/70726f6a/LZ-7?unknown=1" })).toBe(false)
  links.open({ href: ".lazers/tasks/6f74686572/LZ-7" })
  await host.flush()
  expect(host.opened).toEqual([])
  links.open({ href: ".lazers/tasks/70726f6a/LZ-7" })
  await host.flush()
  expect(host.opened).toEqual(["tasks"])
  host.render("tasks")
  expect(host.nodes.has("tasks-split")).toBe(true)
})
test("Plan retries missing registration at startup and stops on navigation or persistent errors", async () => {
  const unavailable = new Error("RPC is unavailable: lz.planning")
  let attempts = 0
  const host = desktop((method) =>
    method !== "nativeList" ? undefined : ++attempts === 1 ? unavailable : { items: [] },
  )
  host.render("plan")
  await host.flush()
  expect(attempts).toBe(2)

  let failed = 0
  const offline = desktop((method) => {
    if (method !== "nativeList") return
    failed++
    return unavailable
  })
  offline.render("plan")
  await offline.flush()
  expect(failed).toBe(5)

  let stale = 0
  const other = desktop((method) => {
    if (method !== "nativeList") return
    stale++
    other.routed.Fire({ ...other.session, id: "elsewhere" })
    return unavailable
  })
  other.render("plan")
  await other.flush()
  expect(stale).toBe(1)
})

test("Full plan opens the linked plan outside page one and ignores stale or foreign links", async () => {
  const older = "a9d39e1c-5c16-47cd-ba9f-8c602022c7e3"
  const newest = "73a6c42f-dfeb-4fba-a534-8b0294557e3d"
  const project = "project/λ"
  const link = (id: string, key = project) => ({
    href: planMarkdownLink(id, key).split("(")[1]!.slice(0, -1),
  })
  const slow = Promise.withResolvers<unknown>()
  const host = desktop((method, { planningID, sessionID }) => {
    if (method === "resolve") return { status: "found", planningID, projectKey: project }
    if (method === "nativeList") return { items: [{ id: newest, title: "Newest" }], next: "more" }
    if (method === "nativeDetail" && sessionID === "session") {
      if (planningID === newest) return slow.promise
      if (planningID === older)
        return {
          id: older,
          title: "Older",
          state: "tasked",
          revision: 3,
          body: {
            plan: {
              objective: "Steps: (1) open (2) select",
              afterPlans: ["parent"],
              acceptance: [{ assertion: "All panels load." }],
              verification: [{ command: "bun run verify" }],
            },
            tasks: [
              {
                draftID: "fix-links",
                proposal: {
                  objective: "Open the exact `plan`.",
                  verification: [{ command: "bun run verify" }],
                  acceptance: [{ assertion: "Preserve [links](https://example.org)." }],
                },
              },
            ],
          },
          parentTitles: { parent: "Prepare links" },
          tasked: [{ draftID: "fix-links", reference: "LZ-12", changedFields: ["writeScope"] }],
          findings: [
            {
              id: "f",
              source: "grounding",
              severity: "major",
              resolution: "revised",
              stale: true,
              revision: 1,
              what: "**Risk**",
              suggestion: "Check project",
            },
          ],
          reviews: [
            {
              id: "rv",
              revision: 2,
              agents: [
                {
                  agent: "grounding",
                  status: "not-run",
                  attempts: 1,
                  tokens: 1000,
                  durationMs: 90000,
                  reason: "interrupted",
                },
              ],
            },
          ],
        }
      return null
    }
  })
  const handler = host.links.get("lazers.plans.native")!
  expect(handler.match(link(older))).toBe(true)
  expect(handler.exists(link(older))).toBe(true)
  expect(handler.exists(link("bad"))).toBe(false)
  expect(handler.exists({ href: ".lazers/plans/ff/" + older })).toBe(false)
  handler.open(link(older, "foreign"))
  await host.flush()
  handler.open({ ...link(older), sessionId: "different-session" })
  handler.open(link("00000000-0000-4000-8000-000000000001"))
  await host.flush()
  expect(host.opened).toEqual([])
  host.render("plan")
  await host.flush()
  handler.open(link(older))
  await host.flush()
  slow.resolve({ id: newest, title: "Newest" })
  await host.flush()
  host.render("plan")
  expect(host.opened).toEqual(["plan"])
  expect(host.nodes.get("objective")?.source).toBe("Steps:\n\n1. open\n2. select")
  expect(host.nodes.has("objective:fix-links")).toBe(false)
  await host.press("scope:fix-links")
  expect(host.nodes.get("objective:fix-links")?.source).toBe("Open the exact `plan`.")
  expect(host.nodes.has("Prepare links")).toBe(true)
  expect(host.nodes.has("checks:fix-links:0")).toBe(false)
  await host.press("checks:@plan")
  expect(host.nodes.get("checks:@plan:0")?.source).toBe("All panels load.")
  await host.press("checks:fix-links")
  expect(host.nodes.get("checks:fix-links:0")?.source).toContain("[links]")
  expect(host.nodes.has("verification:fix-links")).toBe(false)
  await host.press("verification:@plan")
  expect(host.nodes.get("verification:@plan:0")?.source).toBe("```sh\nbun run verify\n```")
  await host.press("edits:fix-links")
  expect(host.nodes.has("Write scope")).toBe(true)
  await host.press("history")
  expect(host.nodes.get("planning:" + newest)?.selected).toBe(false)
  host.nodes.get("plan-tabs")!.onChange!({ value: "review" })
  host.render("plan", 320)
  expect(host.nodes.has("finding:f")).toBe(false)
  await host.press("past")
  await host.press("explain:f")
  expect(host.nodes.get("suggestion")?.source).toBe("Check project")
  expect(host.nodes.get("finding:f")?.source).toBe("**Risk**")
  expect(host.nodes.has("Stale")).toBe(true)
  expect(host.nodes.has("Incomplete")).toBe(true)
  expect(host.nodes.get("reason")?.source).toBe("interrupted")
  handler.open(link(newest))
  host.routed.Fire({ ...host.session, id: "changed" })
  await host.flush()
  expect(host.opened).toEqual(["plan"])
})
test("native Tasks scopes, combines states, follows the cursor and selects a row", async () => {
  const calls: Request[] = []
  const host = desktop((method, input) => {
    if (method === "nativeList") {
      calls.push(input)
      const rows = Array.from({ length: 26 }, (_, i) => ({
        taskID: String(i),
        title: "Task " + i,
        state: "running",
      }))
      const items = input.after ? rows.slice(25) : rows.slice(0, input.limit)
      return { items, count: 26, next: items.length === 25 ? "cursor" : null }
    }
    if (method === "nativeDetail") return { status: "missing" }
  })
  host.render()
  await host.flush()
  host.render()
  expect(host.nodes.get("task:0")?.selected).toBe(true)
  await host.press("task-scope", "project")
  await host.press("task-state-filter", "accepted")
  expect(calls.at(-1)).toMatchObject({ scope: "project", states: ["open", "accepted"] })
  await host.press("task-state-filter", "all")
  expect(calls.at(-1)?.states).toEqual([])
  await host.press("Load more")
  expect(calls.at(-1)?.after).toBe("cursor")
  expect(host.nodes.has("Load more")).toBe(false)
  await host.press("task:25")
  expect(host.nodes.get("task:25")?.selected).toBe(true)
})

test("native controls match task query states and progress", () => {
  const controls = require("../desktop/rune/tasks-controls.js")
  expect(controls.states).toEqual(
    TaskStateFilter.options.map((value) => ({ value, label: taskStateLabel(value) })),
  )
  expect(controls.progress).toEqual(PROGRESS_STEPS)
})

test("Tasks ignores stale sessions and coalesces project invalidations", async () => {
  const slow = Promise.withResolvers<unknown>()
  const calls: string[] = []
  const page = (id: string) => ({
    projectDirectory: "/project",
    items: [{ taskID: id, title: id, state: "running" }],
    count: 1,
    next: null,
  })
  const host = desktop((method, input) => {
    if (method === "nativeDetail") return { status: "missing" }
    if (method !== "nativeList") return
    calls.push(input.sessionID)
    return calls.length === 1 ? slow.promise : page(input.sessionID)
  })
  host.render()
  await host.flush()
  host.session.id = "other"
  host.routed.Fire(host.session)
  host.render()
  await host.flush()
  slow.resolve(page("session"))
  await host.flush()
  host.render()
  expect(host.nodes.has("task:session")).toBe(false)
  expect(host.nodes.has("task:other")).toBe(true)
  const type = "rpc.lazers.tasks.changed"
  const change = (projectDirectory: string) =>
    host.events.get(type)!.Fire({ type, serverId: "local", data: { projectDirectory } })
  change("/unrelated")
  await host.flush()
  expect(calls).toEqual(["session", "other"])
  for (let i = 0; i < 5; i++) change("/project")
  await host.flush()
  expect(calls).toEqual(["session", "other", "other"])
})

test("the task inspector opens its trajectory and comparison and navigates to the changed file", async () => {
  const calls: [string, Request][] = []
  const host = desktop((method, input) => {
    calls.push([method, input])
    if (method === "history") return { revisions: [] }
    if (method === "list") return { integrations: [] }
    if (method === "resolve")
      return {
        available: true,
        taskTitle: "Retry failed uploads",
        identity: { comparisonID: "comparison", baseRevision: "base", headRevision: "head" },
      }
    if (method === "files") return { files: [{ path: "src/queue.ts" }] }
    if (method === "nativeTrajectory") return fixture(trajectory.initial, method, input)
    const value = nativeRead(hero.initial, method, { taskID: input.taskID })
    if (value && "attempts" in value && value.attempts)
      return { ...value, attempts: value.attempts.map((a) => ({ ...a, artifact: "head" })) }
    return value
  })
  host.render()
  await host.flush()
  host.render()
  await host.press("task-inspector-toggle")
  await host.press("task-open-trajectory")
  host.render("trajectory")
  await host.flush()
  host.render("trajectory")
  expect(host.nodes.has("trajectory-timeline")).toBe(true)
  host.render()
  await host.press("task-open-review")
  host.render("review")
  expect(host.opened).toEqual(["trajectory", "review"])
  const id = calls.find(([name]) => name === "nativeDetail")![1].taskID
  expect(id).toBeTruthy()
  for (const name of ["nativeTrajectory", "resolve"])
    expect(calls.find(([key]) => key === name)?.[1].taskID).toBe(id)
  host.nodes.get("changed-src/queue.ts")!.onPress!()
  expect(host.files).toEqual([["session", "src/queue.ts"]])
})

test("Dashboard opens from the sidebar, clears the titlebar and restores focus on close", async () => {
  const host = desktop()
  expect(host.render("dashboard-overlay")).toBeNull()
  host.render("dashboard-sidebar")
  await host.press("dashboard-sidebar-launcher")
  host.render("dashboard-overlay", 1200)
  expect(host.focused).toEqual(["dashboard-close"])
  expect(host.nodes.get("dashboard-card")).toMatchObject({
    pin: { left: 48, right: 48, top: 48, bottom: 48 },
    focusReturn: "dashboard-sidebar-launcher",
  })
  await host.press("dashboard-close")
  expect(host.render("dashboard-overlay")).toBeNull()
})
