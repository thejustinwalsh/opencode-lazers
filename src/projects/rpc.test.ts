import { GambitStore } from "../gambits/store.ts"
import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { registerProject, resetProjectAliasCache } from "../project-key.ts"
import { RunnerStore } from "../runner/store.ts"
import { DelegatedAgentCapacity } from "../runner/delegated-agent-capacity.ts"
import { TaskRepository } from "../storage.ts"
import { effectivePause } from "./pause.ts"
import { activeProfile } from "./profile-store.ts"
import { projectsOperations, registerProjects } from "./rpc.ts"
import type { NativeSettingsView } from "./contract.ts"

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

async function fixture(defaults = {}) {
  const directory = mkdtempSync(join(tmpdir(), "lazers-projects-rpc-"))
  const path = join(directory, "tasks.sqlite")
  const a = new TaskRepository(path, join(directory, "alpha"))
  const b = new TaskRepository(path, join(directory, "beta"))
  cleanups.push(() => {
    a.close()
    b.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const storeA = new RunnerStore(a)
  new RunnerStore(b)
  const keyA = (await registerProject(a, { directory: a.projectDirectory, opencodeProjectID: "a" }))
    .key
  const keyB = (await registerProject(b, { directory: b.projectDirectory, opencodeProjectID: "b" }))
    .key
  const loaded = new Set<string>([a.projectDirectory])
  const ops = projectsOperations(a, { loaded: () => loaded, defaults })
  const planA = crypto.randomUUID()
  a.atomic((db) =>
    db
      .query(
        "INSERT INTO runner_plans(id,project_directory,owner,revision,version,state,body) VALUES(?,?,?,?,?,?,?)",
      )
      .run(planA, a.projectDirectory, "owner", 1, 1, "running", "{}"),
  )
  return { a, b, storeA, keyA, keyB, ops, planA, loaded }
}

test("list returns every project with checkouts, loaded state, pause and settings", async () => {
  const f = await fixture()
  const listing = f.ops.list()
  expect(listing.projects.map((p) => p.key)).toEqual([f.keyA, f.keyB])
  const [alpha, beta] = listing.projects
  expect(alpha).toMatchObject({
    name: "alpha",
    loaded: true,
    pause: null,
    architectContact: null,
    settings: {
      limit: null,
      weight: 1,
      spendCeilingTokens: null,
      worktreeCopyOnWrite: false,
    },
  })
  expect(alpha!.checkouts).toEqual([f.a.projectDirectory])
  expect(beta!.loaded).toBe(false)
  expect(listing.globalPause).toBeNull()
  expect(listing.globalSettings).toMatchObject({ agingMs: 600_000 })
})

test("a pause set through lz.projects is what effectivePause returns", async () => {
  const f = await fixture()
  expect(f.ops.setPause({ kind: "project", key: f.keyA }, true, " Rebuild ")).toEqual({ ok: true })
  expect(effectivePause(f.a, f.planA)).toMatchObject({
    level: "project",
    reason: "Rebuild",
    by: "owner",
  })
  expect(f.ops.list().projects[0]!.pause).toMatchObject({ reason: "Rebuild", by: "owner" })
  f.ops.setPause({ kind: "project", key: f.keyA }, false, "")
  expect(effectivePause(f.a, f.planA)).toBeUndefined()
  expect(f.ops.list().projects[0]!.pause).toBeNull()
})

test("two projects pause independently; global is separate", async () => {
  const f = await fixture()
  f.ops.setPause({ kind: "project", key: f.keyA }, true, "A")
  f.ops.setPause({ kind: "project", key: f.keyB }, true, "B")
  f.ops.setPause({ kind: "project", key: f.keyA }, false, "")
  const listing = f.ops.list()
  expect(listing.projects.map((p) => p.pause?.reason ?? null)).toEqual([null, "B"])
  expect(listing.globalPause).toBeNull()
  f.ops.setPause({ kind: "global" }, true, "Battery")
  expect(f.ops.list().globalPause).toMatchObject({ reason: "Battery", by: "owner" })
  expect(effectivePause(f.a, f.planA)?.level).toBe("global")
})

test("unpausing wakes the scheduler", async () => {
  const f = await fixture()
  let wakes = 0
  const ops = projectsOperations(f.a, { loaded: () => [], wake: () => void wakes++ })
  ops.setPause({ kind: "project", key: f.keyA }, true, "x")
  expect(wakes).toBe(0)
  ops.setPause({ kind: "project", key: f.keyA }, false, "")
  expect(wakes).toBe(1)
})

test("changing project worktree copy-on-write reloads the native strategy", async () => {
  const f = await fixture()
  let handlers: Record<string, (input: never) => Effect.Effect<unknown>> | undefined
  const reloads: number[] = []
  const ctx = {
    rpc: {
      register: (_definition: unknown, registered: Record<string, unknown>) => {
        handlers = registered as typeof handlers
        return Effect.succeed({ events: { emit: () => Effect.void }, dispose: () => {} })
      },
    },
  }
  await Effect.runPromise(
    Effect.scoped(
      registerProjects(ctx as never, f.a, {
        loaded: () => [],
        projectID: "opencode-a",
        reloadWorktreeStrategies: async () => {
          reloads.push(reloads.length + 1)
        },
      }),
    ),
  )
  const setSetting = (name: string, value: unknown) =>
    Effect.runPromise(
      handlers!.setSetting!({
        scope: { kind: "project", key: f.keyA },
        name,
        value,
      } as never),
    )

  expect(await setSetting("worktreeCopyOnWrite", true)).toEqual({ ok: true })
  expect(reloads).toEqual([1])
  expect(await setSetting("worktreeCopyOnWrite", false)).toEqual({ ok: true })
  expect(reloads).toEqual([1, 2])
  expect(await setSetting("planningAutoDispatch", false)).toEqual({ ok: true })
  expect(reloads).toEqual([1, 2])
})

test("a code edit is stored; invalid and taken codes are refused and keep the old code", async () => {
  const f = await fixture()
  const before = f.ops.list().projects.map((p) => p.code)
  expect(f.ops.setCode(f.keyA, "ZED")).toEqual({ ok: true })
  expect(f.ops.list().projects[0]!.code).toBe("ZED")
  expect(f.ops.setCode(f.keyA, "bad code")).toMatchObject({
    ok: false,
    refusal: "PROJECT_CODE_INVALID",
  })
  expect(f.ops.setCode(f.keyB, "ZED")).toMatchObject({ ok: false, refusal: "PROJECT_CODE_TAKEN" })
  expect(f.ops.list().projects.map((p) => p.code)).toEqual(["ZED", before[1]!])
  expect(f.ops.setCode("path:missing", "QQ")).toMatchObject({
    ok: false,
    refusal: "PROJECT_MISSING",
  })
})

test("settings save, validate, and clearing falls back to the option default", async () => {
  const f = await fixture({ project: { spendCeilingTokens: 5000 } })
  const key = f.keyA
  const setting = (name: string, value: unknown) =>
    f.ops.setSetting({ kind: "project", key }, name, value)
  expect(f.ops.list().projects[0]!.settings.spendCeilingTokens).toBe(5000)
  expect(setting("limit", 3)).toEqual({ ok: true })
  expect(setting("weight", 2.5)).toEqual({ ok: true })
  expect(setting("spendCeilingTokens", 100)).toEqual({ ok: true })
  expect(f.ops.list().projects[0]!.settings).toMatchObject({
    limit: 3,
    weight: 2.5,
    spendCeilingTokens: 100,
  })
  expect(f.ops.list().projects[1]!.settings.limit).toBeNull()
  expect(setting("limit", 0)).toMatchObject({ ok: false, refusal: "SETTING_INVALID" })
  expect(setting("limit", 1.5)).toMatchObject({ ok: false, refusal: "SETTING_INVALID" })
  expect(setting("nope", 1)).toMatchObject({ ok: false, refusal: "SETTING_INVALID" })
  expect(setting("limit", "3")).toMatchObject({ ok: false, refusal: "SETTING_INVALID" })
  expect(f.ops.list().projects[0]!.settings.limit).toBe(3)
  setting("limit", null)
  setting("spendCeilingTokens", null)
  expect(f.ops.list().projects[0]!.settings).toMatchObject({
    limit: null,
    spendCeilingTokens: 5000,
  })
  expect(f.ops.setSetting({ kind: "project", key: "path:missing" }, "limit", 1)).toMatchObject({
    ok: false,
    refusal: "PROJECT_MISSING",
  })
  expect(f.ops.setSetting({ kind: "global" }, "globalSlots", 4)).toEqual({ ok: true })
  expect(f.ops.list().globalSettings.globalSlots).toBe(4)
  const quiet = (value: number | null) =>
    f.ops.setSetting({ kind: "global" }, "reviewDebounceSeconds", value)
  expect(quiet(0)).toEqual({ ok: true })
  expect(quiet(-1).ok).toBe(false)
  expect(f.ops.list().globalSettings.reviewDebounceSeconds).toBe(0)
  expect(quiet(null)).toEqual({ ok: true })
  expect(f.ops.list().globalSettings.reviewDebounceSeconds).toBe(60)
})

test("structured and boolean settings save through the RPC and list back", async () => {
  const f = await fixture()
  const project = (name: string, value: unknown) =>
    f.ops.setSetting({ kind: "project", key: f.keyA }, name, value)
  const global = (name: string, value: unknown) => f.ops.setSetting({ kind: "global" }, name, value)
  const external = { kind: "external", providerID: "openrouter", modelID: "x" }
  expect(global("decisionModel", external)).toEqual({ ok: true })
  expect(global("decisionSlicer", "whole")).toEqual({ ok: true })
  expect(project("planningAutoDispatch", false)).toEqual({ ok: true })
  expect(project("worktreeCopyOnWrite", true)).toEqual({ ok: true })
  expect(f.ops.list().globalSettings).toMatchObject({
    decisionModel: external,
    decisionSlicer: "whole",
  })
  expect(f.ops.list().projects[0]!.settings.planningAutoDispatch).toBe(false)
  expect(f.ops.list().projects[0]!.settings.worktreeCopyOnWrite).toBe(true)
  expect(global("decisionModel", { kind: "external" })).toMatchObject({
    ok: false,
    refusal: "SETTING_INVALID",
  })
  expect(project("planningAutoDispatch", "yes")).toMatchObject({
    ok: false,
    refusal: "SETTING_INVALID",
  })
  expect(project("worktreeCopyOnWrite", "yes")).toMatchObject({
    ok: false,
    refusal: "SETTING_INVALID",
  })
  expect(f.ops.list().projects[0]!.settings.worktreeCopyOnWrite).toBe(true)
  expect(global("decisionModel", null)).toEqual({ ok: true })
  expect(f.ops.list().globalSettings.decisionModel).toEqual({ kind: "architect" })
})

test("root capacity distinguishes inherited default, explicit unlimited, and clearing", async () => {
  const f = await fixture()
  const root = join(f.a.projectDirectory, ".worktrees", "feature")
  mkdirSync(root, { recursive: true })
  await new DelegatedAgentCapacity(f.a, f.keyA).ready()
  expect(f.ops.setCapacitySetting({ kind: "global" }, "rootSlots", 4)).toEqual({ ok: true })
  expect(f.ops.setCapacitySetting({ kind: "global" }, "globalSlots", 8)).toEqual({ ok: true })
  expect(f.ops.setCapacitySetting({ kind: "project", key: f.keyA }, "limit", 6)).toEqual({
    ok: true,
  })

  expect(f.ops.capacityStatus({ kind: "root", projectKey: f.keyA, rootKey: root })).toMatchObject({
    ok: true,
    status: {
      configuredLimit: 4,
      configuredSource: "root-default",
      inheritedFrom: "global.rootSlots",
      effectiveLimit: 4,
    },
  })
  expect(f.ops.setRootCapacity(f.keyA, root, 2)).toEqual({ ok: true })
  expect(f.ops.capacityStatus({ kind: "root", projectKey: f.keyA, rootKey: root })).toMatchObject({
    ok: true,
    status: {
      configuredLimit: 2,
      configuredSource: "root-override",
      inheritedFrom: null,
      effectiveLimit: 2,
    },
  })
  expect(f.ops.setRootCapacity(f.keyA, root, null)).toEqual({ ok: true })
  expect(f.ops.capacityStatus({ kind: "root", projectKey: f.keyA, rootKey: root })).toMatchObject({
    ok: true,
    status: {
      configuredLimit: null,
      configuredSource: "root-override",
      inheritedFrom: null,
      effectiveLimit: 6,
    },
  })
  expect(f.ops.clearRootCapacity(f.keyA, root)).toEqual({ ok: true })
  expect(f.ops.capacityStatus({ kind: "root", projectKey: f.keyA, rootKey: root })).toMatchObject({
    ok: true,
    status: { configuredLimit: 4, configuredSource: "root-default", effectiveLimit: 4 },
  })
  expect(f.ops.setRootCapacity(f.keyA, root, 0)).toMatchObject({
    ok: false,
    refusal: "SETTING_INVALID",
  })
})

test("registered capacity RPCs assert session permission before reading or writing", async () => {
  const f = await fixture()
  await new DelegatedAgentCapacity(f.a, f.keyA).ready()
  const permissionCalls: {
    action: string
    resources: string[]
    sessionID: string
    agent: string
  }[] = []
  let deniedAction: string | undefined
  let handlers: Record<string, (input: never) => Effect.Effect<unknown>> | undefined
  let sessionProjectID = "opencode-a"
  const ctx = {
    rpc: {
      register: (_definition: unknown, registered: Record<string, unknown>) => {
        handlers = registered as typeof handlers
        return Effect.succeed({ events: { emit: () => Effect.void }, dispose: () => {} })
      },
    },
    permission: {
      assert: (input: {
        action: string
        resources: string[]
        sessionID: string
        agent: string
      }) => {
        permissionCalls.push(input)
        return input.action === deniedAction
          ? Effect.fail(new Error("capacity permission denied"))
          : Effect.void
      },
    },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({ id: sessionID, projectID: sessionProjectID, agent: "architect" }),
    },
  }
  await Effect.runPromise(
    Effect.scoped(
      registerProjects(ctx as never, f.a, {
        loaded: () => [],
        projectID: "opencode-a",
      }),
    ),
  )
  expect(handlers).toBeDefined()
  const invoke = (name: string, input: unknown) =>
    Effect.runPromise(handlers![name]!(input as never))
  expect(
    await invoke("setCapacitySetting", {
      sessionID: "session-a",
      scope: { kind: "global" },
      name: "globalSlots",
      value: 2,
    }),
  ).toEqual({ ok: true })
  expect(
    await invoke("capacityStatus", {
      sessionID: "session-a",
      scope: { kind: "global" },
    }),
  ).toMatchObject({ ok: true, status: { configuredLimit: 2 } })
  expect(permissionCalls).toEqual([
    {
      action: "lz-project-capacity-write",
      resources: ["*"],
      sessionID: "session-a",
      agent: "architect",
    },
    {
      action: "lz-project-capacity-read",
      resources: ["*"],
      sessionID: "session-a",
      agent: "architect",
    },
  ])
  deniedAction = "lz-project-capacity-write"
  await expect(
    invoke("setCapacitySetting", {
      sessionID: "session-a",
      scope: { kind: "global" },
      name: "globalSlots",
      value: 9,
    }),
  ).rejects.toThrow("capacity permission denied")
  expect(f.ops.list().globalSettings.globalSlots).toBe(2)
  deniedAction = undefined
  sessionProjectID = "foreign-project"
  await expect(
    invoke("capacityStatus", {
      sessionID: "session-a",
      scope: { kind: "global" },
    }),
  ).rejects.toThrow("live session in this OpenCode project")
})

test("native settings returns the bounded project aggregate after session authorization", async () => {
  const f = await fixture()
  const permissionCalls: {
    action: string
    resources: string[]
    sessionID: string
    agent: string
  }[] = []
  let handlers: Record<string, (input: never) => Effect.Effect<unknown>> | undefined
  const ctx = {
    rpc: {
      register: (_definition: unknown, registered: Record<string, unknown>) => {
        handlers = registered as typeof handlers
        return Effect.succeed({ events: { emit: () => Effect.void }, dispose: () => {} })
      },
    },
    permission: {
      assert: (input: (typeof permissionCalls)[number]) => {
        permissionCalls.push(input)
        return Effect.void
      },
    },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({ id: sessionID, projectID: "opencode-a", agent: "architect" }),
    },
  }
  await Effect.runPromise(
    Effect.scoped(
      registerProjects(ctx as never, f.a, {
        loaded: () => [f.a.projectDirectory],
        projectID: "opencode-a",
      }),
    ),
  )
  const result = (await Effect.runPromise(
    handlers!.nativeSettings!({ sessionID: "session-a" } as never),
  )) as NativeSettingsView
  expect(result.projects.map((project) => project.key)).toEqual([f.keyA, f.keyB])
  expect(result.projects[0]).toMatchObject({
    loaded: true,
    settings: { planWorkspaceMode: "isolated" },
  })
  expect(result.globalSettings).toMatchObject({ decisionSlicer: "windows" })
  expect(permissionCalls).toEqual([
    { action: "read", resources: ["*"], sessionID: "session-a", agent: "architect" },
  ])
})

test("agent-instruction Projects RPC reads, compares revisions, and enforces per-agent permissions", async () => {
  const f = await fixture()
  const permissionCalls: {
    action: string
    resources: string[]
    sessionID: string
    agent: string
  }[] = []
  let deniedAction: string | undefined
  let handlers: Record<string, (input: never) => Effect.Effect<unknown>> | undefined
  const nativeSystem = "Native worker system instructions."
  const ctx = {
    rpc: {
      register: (_definition: unknown, registered: Record<string, unknown>) => {
        handlers = registered as typeof handlers
        return Effect.succeed({ events: { emit: () => Effect.void }, dispose: () => {} })
      },
    },
    permission: {
      assert: (input: (typeof permissionCalls)[number]) => {
        permissionCalls.push(input)
        return input.action === deniedAction
          ? Effect.fail(new Error("agent instruction permission denied"))
          : Effect.void
      },
    },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({ id: sessionID, projectID: "opencode-a", agent: "architect" }),
    },
    agent: {
      get: () =>
        Effect.succeed({
          data: { id: "lazers-implementor", system: nativeSystem },
        }),
    },
  }
  await Effect.runPromise(
    Effect.scoped(
      registerProjects(ctx as never, f.a, {
        loaded: () => [],
        projectID: "opencode-a",
      }),
    ),
  )
  const invoke = (name: string, input: unknown) =>
    Effect.runPromise(handlers![name]!(input as never))
  const baseInput = {
    sessionID: "session-a",
    key: f.keyA,
    agentID: "lazers-implementor",
  }

  expect(await invoke("agentInstructions", baseInput)).toMatchObject({
    ok: true,
    view: {
      projectKey: f.keyA,
      agentID: "lazers-implementor",
      revision: 0,
      nativeSystem,
      supplement: null,
    },
  })
  expect(
    await invoke("setAgentInstructions", {
      ...baseInput,
      expectedRevision: 0,
      instructions: "Keep changes local to the task.",
    }),
  ).toMatchObject({
    ok: true,
    view: { revision: 1, supplement: "Keep changes local to the task." },
  })
  expect(
    await invoke("setAgentInstructions", {
      ...baseInput,
      expectedRevision: 0,
      instructions: "Stale replacement.",
    }),
  ).toMatchObject({
    ok: false,
    refusal: "REVISION_CONFLICT",
    current: { revision: 1, supplement: "Keep changes local to the task." },
  })
  expect(permissionCalls.map((call) => call.action)).toEqual([
    "lz-project-agent-instructions-read",
    "lz-project-agent-instructions-write",
    "lz-project-agent-instructions-write",
  ])
  expect(permissionCalls[0]).toEqual({
    action: "lz-project-agent-instructions-read",
    resources: [f.a.projectDirectory],
    sessionID: "session-a",
    agent: "architect",
  })

  deniedAction = "lz-project-agent-instructions-write"
  await expect(
    invoke("setAgentInstructions", {
      ...baseInput,
      expectedRevision: 1,
      instructions: "Denied replacement.",
    }),
  ).rejects.toThrow("agent instruction permission denied")
  expect(f.ops.agentInstructionSupplement(f.keyA, "lazers-implementor")).toMatchObject({
    ok: true,
    supplement: { revision: 1, instructions: "Keep changes local to the task." },
  })
})

test("a project's Architect-contact pause is shown with its reason", async () => {
  const f = await fixture()
  f.storeA.setArchitectContact("paused", "Fallow run")
  expect(f.ops.list().projects[0]!.architectContact).toEqual({ reason: "Fallow run" })
  expect(f.ops.list().projects[1]!.architectContact).toBeNull()
})

// --- project profile ---

const goodProfile = {
  verify: [{ id: "ok", command: "true" }],
  source: { include: ["*.txt"] },
}

/** A registered project in a real git repository, with a worktree stand-in for the native API. */
async function profileFixture() {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "lazers-profile-rpc-")))
  const directory = join(parent, "project")
  mkdirSync(directory)
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", "-C", directory, ...args], { stdout: "pipe", stderr: "pipe" })
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", "git@h.com:a/p.git")
  writeFileSync(join(directory, "a.txt"), "x\n")
  git("add", "-A")
  git("-c", "user.name=f", "-c", "user.email=f@example.invalid", "commit", "-q", "-m", "base")
  const repository = new TaskRepository(join(parent, "db.sqlite"), directory)
  cleanups.push(() => {
    resetProjectAliasCache()
    repository.close()
    rmSync(parent, { recursive: true, force: true })
  })
  new RunnerStore(repository)
  const { key } = await registerProject(repository, { directory, opencodeProjectID: "p" })
  const other = new TaskRepository(join(parent, "db.sqlite"), join(parent, "other"))
  cleanups.push(() => other.close())
  const otherKey = (
    await registerProject(other, { directory: other.projectDirectory, opencodeProjectID: "o" })
  ).key
  const ops = projectsOperations(repository, {
    loaded: () => [directory],
    dataDirectory: join(parent, "data"),
    proofWorkspace: {
      async create({ base, name }) {
        const target = join(`${directory}.worktrees`, name)
        mkdirSync(`${directory}.worktrees`, { recursive: true })
        git("worktree", "add", "--detach", target, base)
        return target
      },
      async remove(target) {
        git("worktree", "remove", "--force", target)
      },
    },
  })
  cleanups.push(() => rmSync(`${directory}.worktrees`, { recursive: true, force: true }))
  return { repository, directory, key, otherKey, ops }
}

test("profile: no revisions reads as none, and list gains only the profile and dismissal fields", async () => {
  const f = await profileFixture()
  expect(f.ops.profile(f.key)).toEqual({ key: f.key, history: [], setupDismissedAt: null })
  expect(f.ops.list().projects.find((p) => p.key === f.key)).toMatchObject({
    profile: { state: "none" },
    settings: { setupDismissedAt: null },
  })
})

test("profile: a stored repository-map source filter shows as the legacy source", async () => {
  const f = await profileFixture()
  f.repository.atomic((db) =>
    db
      .query("INSERT INTO repo_map_sources VALUES(?,?,?,?)")
      .run(f.directory, JSON.stringify(["src/**/*.ts"]), "[]", 1),
  )
  expect(f.ops.profile(f.key).legacySource).toEqual({ include: ["src/**/*.ts"], exclude: [] })
})

test("a save proves the commands and is the active revision at once; a second save supersedes it", async () => {
  const f = await profileFixture()
  expect(f.ops.verification()).toMatchObject({
    summary: { key: f.key, state: "no-profile" },
    active: null,
    history: [],
    next: null,
  })
  const outcome = await f.ops.saveProfile({ key: f.key, profile: goodProfile, reason: "first" })
  expect(outcome).toMatchObject({ ok: true, revision: 1 })
  if (!outcome.ok) throw new Error("unreachable")
  expect(outcome.proofs.map((p) => `${p.key}:${p.outcome}`)).toEqual(["verify:ok:proven"])
  expect(outcome.changes.every((c) => c.kind === "added")).toBe(true)
  // Active immediately, with no further step.
  expect(f.ops.list().projects.find((p) => p.key === f.key)!.profile).toEqual({
    state: "active",
    revision: 1,
  })
  expect(activeProfile(f.repository, f.directory)?.revision).toBe(1)
  expect(f.ops.profile(f.key).active?.profile).toMatchObject({ verify: [{ id: "ok" }] })
  const second = await f.ops.saveProfile({
    key: f.key,
    profile: { ...goodProfile, verify: [{ id: "ok", command: "true # again" }] },
    reason: "second",
  })
  expect(second).toMatchObject({ ok: true, revision: 2 })
  if (!second.ok) throw new Error("unreachable")
  expect(second.changes).toEqual([
    { field: "verify", kind: "changed", key: "ok", before: "true", after: "true # again" },
  ])
  const view = f.ops.profile(f.key)
  expect(view.active?.revision).toBe(2)
  expect(view.history.map((revision) => [revision.revision, revision.state])).toEqual([
    [1, "superseded"],
  ])
  expect(f.ops.verification()).toMatchObject({
    summary: { key: f.key, state: "active", revision: 2, proofCounts: { proven: 1, failed: 0 } },
    active: {
      author: { kind: "owner" },
      reason: "second",
      profile: { verify: [{ id: "ok", command: "true # again" }] },
      proofs: [{ key: "verify:ok", outcome: "proven" }],
    },
    history: [{ revision: 1, reason: "first" }],
    next: null,
  })
  expect(f.ops.verification(1)?.history).toEqual([])
})

test("an invalid profile is refused with its field and stores nothing", async () => {
  const f = await profileFixture()
  const outcome = await f.ops.saveProfile({
    key: f.key,
    profile: { ...goodProfile, verify: [] },
    reason: "bad",
  })
  expect(outcome).toMatchObject({ ok: false, refusal: "PROFILE_INVALID" })
  expect(!outcome.ok && outcome.message).toContain("verify")
  expect(f.ops.profile(f.key).active).toBeUndefined()
})

test("saving for another project's key is refused as not loaded", async () => {
  const f = await profileFixture()
  expect(
    await f.ops.saveProfile({ key: f.otherKey, profile: goodProfile, reason: "x" }),
  ).toMatchObject({ ok: false, refusal: "PROJECT_NOT_LOADED" })
})

test("credential-looking env names are listed with the revision", async () => {
  const f = await profileFixture()
  await f.ops.saveProfile({
    key: f.key,
    profile: { ...goodProfile, env: ["NPM_TOKEN", "CARGO_HOME"] },
    reason: "x",
  })
  expect(f.ops.profile(f.key).active?.credentialLikeEnv).toEqual(["NPM_TOKEN"])
})

// --- setup notice ---

test("setup accepts this project’s session before an agent is selected and rejects foreign sessions", async () => {
  const f = await profileFixture()
  const calls: { method: string; input: Record<string, any> }[] = []
  const { Effect } = await import("effect")
  const ops = projectsOperations(f.repository, {
    loaded: () => [f.directory],
    sessionOf: async (id) => (id === "mine" ? { id, archived: false } : null),
    setupSession: {
      create: (input: any) => Effect.sync(() => void calls.push({ method: "create", input })),
      prompt: (input: any) => Effect.sync(() => void calls.push({ method: "prompt", input })),
    } as never,
  })
  expect(await ops.setupStatus("mine")).toMatchObject({
    ok: true,
    key: f.key,
    state: "none",
    dismissed: false,
  })
  expect(await ops.setupStatus("foreign")).toMatchObject({
    ok: false,
    refusal: "PROJECT_NOT_LOADED",
  })
  expect(ops.dismissSetup(f.key)).toEqual({ ok: true })
  expect(await ops.setupStatus("mine")).toMatchObject({ dismissed: true })
  const started = await ops.startSetup("mine")
  expect(started).toMatchObject({ ok: true })
  expect(calls[0]!.input).toMatchObject({
    agent: "architect",
    metadata: { lazersProjectSetup: f.key },
  })
  expect(calls[1]!.input.text.startsWith("## Setting up this project's verification profile")).toBe(
    true,
  )
  expect((await ops.setupStatus("mine")) as never).toMatchObject({ dismissed: false })
  expect(await ops.startSetup("foreign")).toMatchObject({ ok: false })
})

test("a setup session that cannot be prompted leaves the dismissal in place", async () => {
  const f = await profileFixture()
  const { Effect } = await import("effect")
  const ops = projectsOperations(f.repository, {
    loaded: () => [f.directory],
    sessionOf: async (id) => ({ id, agent: "architect", archived: false }),
    setupSession: {
      create: () => Effect.void,
      prompt: () => Effect.fail(new Error("no model")),
    } as never,
  })
  ops.dismissSetup(f.key)
  expect(await ops.startSetup("s")).toMatchObject({ ok: false, refusal: "PROJECT_NOT_LOADED" })
  expect(await ops.setupStatus("s")).toMatchObject({ dismissed: true })
  expect(ops.resumeSetupNotice(f.key)).toEqual({ ok: true })
  expect(await ops.setupStatus("s")).toMatchObject({ dismissed: false })
})

test("setupStatus reports an active profile", async () => {
  const f = await profileFixture()
  const ops = projectsOperations(f.repository, {
    loaded: () => [f.directory],
    sessionOf: async (id) => ({ id, agent: "architect", archived: false }),
    proofWorkspace: undefined as never,
  })
  const withWorkspace = f.ops
  await withWorkspace.saveProfile({ key: f.key, profile: goodProfile, reason: "x" })
  expect(await ops.setupStatus("s")).toMatchObject({ state: "active", skillReviewDue: true })
  new GambitStore(f.repository).saveSkillMap(0, [])
  expect(await ops.setupStatus("s")).toMatchObject({ skillReviewDue: false })
  f.repository.atomic((db) =>
    db.query("UPDATE gambit_skill_maps SET reviewed_at=1 WHERE checkout=?").run(f.directory),
  )
  expect(await ops.setupStatus("s")).toMatchObject({ skillReviewDue: true })
})

test("saving a profile drops the stored source filter of every checkout, in one transaction", async () => {
  const f = await profileFixture()
  // A second checkout of the same project, with its own stored filter.
  const second = join(f.directory, "..", "second-checkout")
  mkdirSync(second)
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", "-C", second, ...args], { stdout: "pipe", stderr: "pipe" })
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", "git@h.com:a/p.git")
  const other = new TaskRepository(f.repository.path, second)
  const registered = await registerProject(other, { directory: second, opencodeProjectID: "p" })
  other.close()
  expect(registered.key).toBe(f.key)
  const seed = (directory: string) =>
    f.repository.atomic((db) =>
      db
        .query("INSERT INTO repo_map_sources VALUES(?,?,?,?)")
        .run(directory, JSON.stringify(["src/**/*.ts"]), "[]", 1),
    )
  seed(f.directory)
  seed(second)
  const rows = () =>
    f.repository.read(
      (db) => db.query("SELECT COUNT(*) AS n FROM repo_map_sources").get() as { n: number },
    ).n
  expect(rows()).toBe(2)
  await f.ops.saveProfile({ key: f.key, profile: goodProfile, reason: "x" })
  expect(rows()).toBe(0)
})
