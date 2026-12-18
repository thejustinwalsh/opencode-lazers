import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TaskRepository } from "../storage.ts"
import { registerProject } from "../project-key.ts"
import {
  spendCeilingFor,
  globalSettings,
  projectSettings,
  setGlobalSetting,
  setProjectSetting,
  withProjectWorkspaceMode,
} from "./settings.ts"

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})
function repository() {
  const directory = mkdtempSync(join(tmpdir(), "lazers-settings-"))
  const repo = new TaskRepository(join(directory, "tasks.sqlite"), "/repo")
  cleanups.push(() => {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return repo
}

test("built-in defaults apply when nothing is stored or passed", () => {
  const repo = repository()
  expect(globalSettings(repo)).toMatchObject({
    globalSlots: null,
    agingMs: 600_000,
  })
  expect(projectSettings(repo, "k")).toMatchObject({
    limit: null,
    weight: 1,
    spendCeilingTokens: null,
    worktreeCopyOnWrite: false,
  })
})

test("a stored value wins over a passed default; clearing falls back to the default", () => {
  const repo = repository()
  expect(globalSettings(repo, { agingMs: 64 }).agingMs).toBe(64)
  setGlobalSetting(repo, "agingMs", 256)
  expect(globalSettings(repo, { agingMs: 64 }).agingMs).toBe(256)
  setGlobalSetting(repo, "agingMs", undefined)
  expect(globalSettings(repo, { agingMs: 64 }).agingMs).toBe(64)
  expect(globalSettings(repo).agingMs).toBe(600_000)
  setProjectSetting(repo, "k", "spendCeilingTokens", 5_000)
  expect(projectSettings(repo, "k", { spendCeilingTokens: 9_000 }).spendCeilingTokens).toBe(5_000)
  setProjectSetting(repo, "k", "spendCeilingTokens", undefined)
  expect(projectSettings(repo, "k", { spendCeilingTokens: 9_000 }).spendCeilingTokens).toBe(9_000)
})

test("a stored null overrides a passed default", () => {
  const repo = repository()
  setProjectSetting(repo, "k", "spendCeilingTokens", null)
  expect(projectSettings(repo, "k", { spendCeilingTokens: 9_000 }).spendCeilingTokens).toBeNull()
})

test("project settings of one key do not leak to another or to global", () => {
  const repo = repository()
  setProjectSetting(repo, "a", "weight", 3)
  setProjectSetting(repo, "a", "limit", 2)
  expect(projectSettings(repo, "a")).toMatchObject({ weight: 3, limit: 2 })
  expect(projectSettings(repo, "b")).toMatchObject({ weight: 1, limit: null })
  expect(globalSettings(repo)).toMatchObject({
    globalSlots: null,
    agingMs: 600_000,
  })
})

test("invalid values are refused and leave the stored value", () => {
  const repo = repository()
  expect(() => setProjectSetting(repo, "k", "weight", 0)).toThrow()
  expect(() => setProjectSetting(repo, "k", "weight", -1)).toThrow()
  expect(() => setProjectSetting(repo, "k", "limit", 0)).toThrow()
  expect(() => setGlobalSetting(repo, "globalSlots", 0)).toThrow()
  expect(() => setGlobalSetting(repo, "globalSlots", 1.5)).toThrow()
  setGlobalSetting(repo, "globalSlots", 4)
  expect(() => setGlobalSetting(repo, "globalSlots", 0)).toThrow()
  expect(globalSettings(repo).globalSlots).toBe(4)
  expect(() => setProjectSetting(repo, "global", "weight", 2)).toThrow()
})

test("an invalid passed default or a corrupt stored value is ignored", () => {
  const repo = repository()
  expect(globalSettings(repo, { agingMs: -5 }).agingMs).toBe(600_000)
  repo.atomic((db) =>
    db.query("INSERT INTO lazers_settings VALUES('global','agingMs','\"fast\"',0)").run(),
  )
  expect(globalSettings(repo).agingMs).toBe(600_000)
})

test("the spend ceiling is the stored project value, else the plugin option, else none", async () => {
  const repo = repository()
  expect(spendCeilingFor(repo, "/repo", 7_000)).toBe(7_000)
  expect(spendCeilingFor(repo, "/repo", undefined)).toBeUndefined()
  const { key } = await registerProject(repo, { directory: "/repo", opencodeProjectID: "p" })
  expect(spendCeilingFor(repo, "/repo", 7_000)).toBe(7_000)
  setProjectSetting(repo, key, "spendCeilingTokens", 3_000)
  expect(spendCeilingFor(repo, "/repo", 7_000)).toBe(3_000)
  setProjectSetting(repo, key, "spendCeilingTokens", null)
  expect(spendCeilingFor(repo, "/repo", 7_000)).toBeUndefined()
  setProjectSetting(repo, key, "spendCeilingTokens", undefined)
  expect(spendCeilingFor(repo, "/repo", 7_000)).toBe(7_000)
})

test("a structured setting round-trips and is validated per name", () => {
  const repo = repository()
  expect(globalSettings(repo).decisionModel).toEqual({ kind: "architect" })
  expect(globalSettings(repo).decisionSlicer).toBe("windows")
  const external = { kind: "external", providerID: "openrouter", modelID: "x" } as const
  setGlobalSetting(repo, "decisionModel", external)
  expect(globalSettings(repo).decisionModel).toEqual(external)
  setGlobalSetting(repo, "decisionSlicer", "whole")
  expect(globalSettings(repo).decisionSlicer).toBe("whole")
  expect(() => setGlobalSetting(repo, "decisionModel", { kind: "external" } as never)).toThrow(
    /Invalid decisionModel/,
  )
  expect(() => setGlobalSetting(repo, "decisionSlicer", "other" as never)).toThrow(
    /Invalid decisionSlicer/,
  )
  expect(globalSettings(repo).decisionModel).toEqual(external)
  setGlobalSetting(repo, "decisionModel", undefined)
  expect(globalSettings(repo).decisionModel).toEqual({ kind: "architect" })
})

test("project boolean settings keep their independent defaults and stored values", () => {
  const repo = repository()
  expect(projectSettings(repo, "k").planningAutoDispatch).toBe(true)
  expect(projectSettings(repo, "k").worktreeCopyOnWrite).toBe(false)
  setProjectSetting(repo, "k", "planningAutoDispatch", false)
  setProjectSetting(repo, "k", "worktreeCopyOnWrite", true)
  expect(projectSettings(repo, "k").planningAutoDispatch).toBe(false)
  expect(projectSettings(repo, "k").worktreeCopyOnWrite).toBe(true)
  expect(projectSettings(repo, "other").planningAutoDispatch).toBe(true)
  expect(projectSettings(repo, "other").worktreeCopyOnWrite).toBe(false)
  expect(() => setProjectSetting(repo, "k", "planningAutoDispatch", 1 as never)).toThrow()
  expect(() => setProjectSetting(repo, "k", "worktreeCopyOnWrite", 1 as never)).toThrow()
})

test("a database written before structured values reads unchanged", () => {
  const repo = repository()
  // The rows the previous code wrote: JSON text per number setting, nothing for the new names.
  repo.atomic((db) => {
    const put = db.query("INSERT INTO lazers_settings VALUES(?,?,?,0)")
    put.run("global", "globalSlots", "4")
    put.run("global", "agingMs", "1200000")
    put.run("global", "historyCacheMB", "64")
    put.run("k", "limit", "2")
    put.run("k", "weight", "2.5")
    put.run("k", "spendCeilingTokens", "null")
  })
  expect(globalSettings(repo)).toEqual({
    developerMode: false,
    globalSlots: 4,
    rootSlots: null,
    reviewPollSeconds: 240,
    reviewDiscoverySeconds: 240,
    reviewMissingGraceSeconds: 240,
    reviewDebounceSeconds: 60,
    agingMs: 1_200_000,
    decisionModel: { kind: "architect" },
    decisionSlicer: "windows",
  })
  expect(projectSettings(repo, "k")).toEqual({
    repositoryReview: { requiredHumanApprovals: 0, retryTestJobs: [] },
    limit: 2,
    weight: 2.5,
    spendCeilingTokens: null,
    planningAutoDispatch: true,
    worktreeCopyOnWrite: false,
    planWorkspaceMode: "isolated",
    setupDismissedAt: null,
  })
})

test("an omitted plan workspaceMode resolves through the project setting; an explicit mode wins", async () => {
  const repo = repository()
  const { key } = await registerProject(repo, { directory: "/repo", opencodeProjectID: "p" })
  const omitted = withProjectWorkspaceMode({ requestID: "r", objective: "o" }, repo, "/repo")
  expect((omitted as { workspaceMode: string }).workspaceMode).toBe("isolated")
  setProjectSetting(repo, key, "planWorkspaceMode", "shared")
  const shared = withProjectWorkspaceMode({ requestID: "r", objective: "o" }, repo, "/repo")
  expect((shared as { workspaceMode: string }).workspaceMode).toBe("shared")
  const explicit = withProjectWorkspaceMode(
    { requestID: "r", objective: "o", workspaceMode: "shared" },
    repo,
    "/repo",
  )
  expect((explicit as { workspaceMode: string }).workspaceMode).toBe("shared")
  // An unregistered directory leaves the input untouched for the schema default.
  const unknown = withProjectWorkspaceMode({ requestID: "r", objective: "o" }, repo, "/other")
  expect(unknown).toEqual({ requestID: "r", objective: "o" })
})
