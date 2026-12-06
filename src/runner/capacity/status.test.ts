import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { registerProject } from "../../project-key.ts"
import {
  setGlobalSetting,
  setProjectSetting,
  setRootCapacityLimit,
} from "../../projects/settings.ts"
import { TaskRepository } from "../../storage.ts"
import { findSource, type StreamContext } from "../../streams/source.ts"
import { PROJECTS_SOURCES } from "../../streams/sources/projects-ref.ts"
import { projectsCapacitySource } from "../../streams/sources/projects.ts"
import { DelegatedAgentCapacity } from "../delegated-agent-capacity.ts"
import { physicalWorkspaceKey } from "../plan-workspace/binding.ts"
import { capacityStatus } from "./status.ts"
import { RunnerStore } from "../store.ts"
import type { Database } from "bun:sqlite"

const fixtures: Array<{
  repository: TaskRepository
  directory: string
  otherRepositories?: TaskRepository[]
}> = []
afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fixture.repository.close()
    for (const repository of fixture.otherRepositories ?? []) repository.close()
    rmSync(fixture.directory, { recursive: true, force: true })
  }
})

test("registered capacity stream authorizes its session and reports effective root bounds", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lazers-capacity-status-"))
  const projectDirectory = join(directory, "project")
  const rootKey = join(directory, "plan-home")
  mkdirSync(projectDirectory)
  mkdirSync(rootKey)
  const repository = new TaskRepository(join(directory, "tasks.sqlite"), projectDirectory)
  fixtures.push({ repository, directory })
  new RunnerStore(repository)
  const projectKey = (
    await registerProject(repository, { directory: projectDirectory, opencodeProjectID: "p" })
  ).key
  await new DelegatedAgentCapacity(repository, projectKey).ready()
  setGlobalSetting(repository, "rootSlots", 5)
  setGlobalSetting(repository, "globalSlots", 8)
  setProjectSetting(repository, projectKey, "limit", 6)
  const physicalRootKey = physicalWorkspaceKey(rootKey)
  setRootCapacityLimit(repository, projectKey, physicalRootKey, 3)

  const permissionChecks: Array<[string, string, readonly string[] | undefined]> = []
  const context: StreamContext = {
    projectID: "p",
    projectDirectory,
    projectIds: (id) => [id],
    assertRead: async () => {},
    read: <T>(run: (db: Database) => T) => repository.read(run),
    assertAction: async (sessionID, action, resources) => {
      permissionChecks.push([sessionID, action, resources])
    },
  }
  const filter = await projectsCapacitySource.authorize!(
    { sessionID: "session-a", scopeKind: "root", projectKey, rootKey },
    context,
  )
  const selection = projectsCapacitySource.filter(filter)
  const row = repository.read((db) =>
    db
      .query<
        {
          scope_id: string
          configured_limit: number | null
          configured_source: string
          inherited_from: string | null
          effective_limit: number | null
          remaining: number | null
        },
        (string | number | null)[]
      >(
        `SELECT scope_id,configured_limit,configured_source,inherited_from,effective_limit,remaining
         FROM ${projectsCapacitySource.table} WHERE ${selection.where}`,
      )
      .get(...selection.params),
  )
  expect(findSource(PROJECTS_SOURCES.capacity)?.name).toBe(PROJECTS_SOURCES.capacity)
  expect(permissionChecks).toEqual([["session-a", "lz-project-capacity-read", [physicalRootKey]]])
  expect(row).toMatchObject({
    scope_id: `root:${JSON.stringify([projectKey, physicalRootKey])}`,
    configured_limit: 3,
    configured_source: "root-override",
    inherited_from: null,
    effective_limit: 3,
    remaining: 3,
  })
  const unseenRoot = join(directory, "unseen-root")
  mkdirSync(unseenRoot)
  expect(
    capacityStatus(repository, {
      kind: "root",
      projectKey,
      rootKey: physicalWorkspaceKey(unseenRoot),
    }),
  ).toMatchObject({
    configuredLimit: 5,
    configuredSource: "root-default",
    inheritedFrom: "global.rootSlots",
    effectiveLimit: 5,
    remaining: 5,
  })
})

test("capacity stream permissions follow the filtered project instead of the serving project", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lazers-capacity-scope-"))
  const servingDirectory = join(directory, "serving")
  const selectedDirectory = join(directory, "selected")
  mkdirSync(servingDirectory)
  mkdirSync(selectedDirectory)
  const repository = new TaskRepository(join(directory, "tasks.sqlite"), servingDirectory)
  fixtures.push({ repository, directory })
  new RunnerStore(repository)
  const serving = await registerProject(repository, {
    directory: servingDirectory,
    opencodeProjectID: "serving",
  })
  const selectedRepository = new TaskRepository(join(directory, "tasks.sqlite"), selectedDirectory)
  fixtures[fixtures.length - 1]!.otherRepositories = [selectedRepository]
  const selected = await registerProject(selectedRepository, {
    directory: selectedDirectory,
    opencodeProjectID: "selected",
  })
  await new DelegatedAgentCapacity(repository, serving.key).ready()
  const checks: Array<readonly string[] | undefined> = []
  const context: StreamContext = {
    projectID: "serving",
    projectDirectory: servingDirectory,
    projectIds: (id) => [id],
    assertRead: async () => {},
    read: <T>(run: (db: Database) => T) => repository.read(run),
    assertAction: async (_sessionID, _action, resources) => {
      checks.push(resources)
    },
  }

  await projectsCapacitySource.authorize!(
    { sessionID: "session-a", scopeKind: "project", projectKey: selected.key },
    context,
  )

  expect(checks).toEqual([
    [...new Set([physicalWorkspaceKey(selectedDirectory), selectedDirectory])],
  ])
})
