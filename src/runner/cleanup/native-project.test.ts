import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { nativeHost } from "../native.ts"
import type { NativeInboxClient, NativeInboxDependencies } from "../native.ts"
import type { Plugin } from "@opencode/plugin/effect"
import type { TaskRepository } from "../../storage.ts"

type NativeWorkerActivity = "input" | "form" | "permission" | "shell" | "child" | "job"

test("native cleanup resolves a changed session project ID through the exact project registry record", async () => {
  const projectDirectory = mkdtempSync(join(tmpdir(), "lazers-native-cleanup-project-"))
  const foreignDirectory = mkdtempSync(join(tmpdir(), "lazers-native-cleanup-foreign-"))
  const projects = [
    { id: "current-project", canonical: projectDirectory },
    { id: "drifted-project", canonical: projectDirectory },
    { id: "foreign-project", canonical: foreignDirectory },
    { id: "duplicate-project", canonical: projectDirectory },
    { id: "duplicate-project", canonical: foreignDirectory },
  ]
  const projectListInputs: Array<{ archived?: boolean } | undefined> = []
  const client = {
    server: { info: async () => ({ pid: 42, version: "2.3.0" }) },
    project: {
      list: async (input?: { archived?: boolean }) => {
        projectListInputs.push(input)
        return projects
      },
    },
  } as unknown as NativeInboxClient
  const dependencies: NativeInboxDependencies = {
    discover: async () => ({ url: "https://opencode.localhost", auth: undefined }),
    make: () => client,
    processID: () => 42,
  }
  const host = nativeHost(
    {
      app: { version: "2.3.0" },
      location: {
        directory: projectDirectory,
        project: { id: "current-project", canonical: projectDirectory },
      },
    } as unknown as Plugin.Context,
    { projectDirectory } as TaskRepository,
    dependencies,
  )

  try {
    expect(await host.nativeProjectCanonicalDirectory("drifted-project")).toBe(projectDirectory)
    expect(await host.nativeProjectCanonicalDirectory("foreign-project")).toBe(foreignDirectory)
    expect(await host.nativeProjectCanonicalDirectory("missing-project")).toBeUndefined()
    expect(await host.nativeProjectCanonicalDirectory("duplicate-project")).toBeUndefined()
    expect(projectListInputs.every((input) => input?.archived === true)).toBe(true)
  } finally {
    rmSync(projectDirectory, { recursive: true, force: true })
    rmSync(foreignDirectory, { recursive: true, force: true })
  }
})

test("native integrated-worker retirement accepts project-ID drift only for the canonical repository", async () => {
  const projectDirectory = mkdtempSync(join(tmpdir(), "lazers-native-retire-project-"))
  const foreignDirectory = mkdtempSync(join(tmpdir(), "lazers-native-retire-foreign-"))
  const workspace = join(projectDirectory, ".worktrees", "worker")
  let archived = false
  let busy = false
  let activateDuringProjectLookup = false
  let injectedActivity: NativeWorkerActivity | undefined
  let activityLookup: number | undefined
  let activityLookupKind: NativeWorkerActivity | undefined
  let projectLookups = 0
  let sessionAtActivityLookup: string | undefined
  const session = () => ({
    id: "ses_worker",
    projectID: "drifted-project",
    agent: "lazers-implementor",
    location: { directory: workspace },
    metadata: { lazersAttemptID: "attempt-1" },
    outcome: "succeeded",
    time: { idle: 2, ...(busy ? { busy: 3 } : {}), ...(archived ? { archived: 3 } : {}) },
  })
  let projectCanonical = projectDirectory
  const client = {
    experimental: {
      job: {
        list: async () =>
          injectedActivity === "job" ? [{ id: "pending-result", status: "completed" }] : [],
      },
    },
    server: { info: async () => ({ pid: 42, version: "2.3.0" }) },
    project: {
      list: async () => {
        projectLookups++
        if (activateDuringProjectLookup) busy = true
        if (projectLookups === activityLookup) {
          sessionAtActivityLookup = JSON.stringify(session())
          injectedActivity = activityLookupKind
        }
        return [{ id: "drifted-project", canonical: projectCanonical }]
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) =>
        sessionID === "ses_child"
          ? {
              id: "ses_child",
              projectID: "drifted-project",
              agent: "lazers-implementor",
              location: { directory: workspace },
              metadata: { lazersAttemptID: "attempt-child" },
              parentID: "ses_worker",
              time: { idle: 1 },
            }
          : session(),
      active: async () => (injectedActivity === "child" ? { ses_child: { type: "running" } } : {}),
      update: async ({ archived: value }: { archived: boolean }) => {
        archived = value
      },
      inbox: {
        list: async () =>
          injectedActivity === "input"
            ? [{ id: "input-1", type: "user", delivery: "pending" }]
            : [],
      },
    },
    debug: { location: { list: async () => [{ directory: workspace }] } },
    permission: {
      request: {
        list: async () => ({
          location: { directory: workspace },
          data:
            injectedActivity === "permission"
              ? [{ id: "permission-1", sessionID: "ses_worker" }]
              : [],
        }),
      },
    },
    form: {
      list: async () => ({
        location: { directory: workspace },
        data: injectedActivity === "form" ? [{ id: "form-1", sessionID: "ses_worker" }] : [],
      }),
    },
    shell: {
      list: async () => ({
        location: { directory: workspace },
        data:
          injectedActivity === "shell"
            ? [
                {
                  id: "shell-1",
                  status: "running",
                  cwd: workspace,
                  time: { started: 1 },
                },
              ]
            : [],
      }),
    },
  } as unknown as NativeInboxClient
  const dependencies: NativeInboxDependencies = {
    discover: async () => ({ url: "https://opencode.localhost", auth: undefined }),
    make: () => client,
    processID: () => 42,
  }
  const assignment = { policy: "{}", plan_body: "{}" }
  const repository = {
    projectDirectory,
    read: (run: (db: never) => unknown) =>
      run({
        query: () => ({
          get: () => assignment,
        }),
      } as never),
  } as unknown as TaskRepository
  const host = nativeHost(
    {
      app: { version: "2.3.0" },
      location: {
        directory: projectDirectory,
        project: { id: "current-project", canonical: projectDirectory },
      },
    } as unknown as Plugin.Context,
    repository,
    dependencies,
  )

  try {
    const input = {
      projectID: "current-project",
      attemptID: "attempt-1",
      agentID: "lazers-implementor",
      sessionID: "ses_worker",
      workspace,
    }
    for (const workerAgent of ["auditor", "project-reviewer"]) {
      assignment.plan_body = JSON.stringify({ workerAgent })
      await expect(host.retireIntegratedWorker!(input)).rejects.toThrow(
        "does not match the attempt's recorded agent",
      )
      expect(archived).toBe(false)
    }
    assignment.plan_body = "{}"
    await host.retireIntegratedWorker!(input)
    expect(archived).toBe(true)

    archived = false
    client.shellWorkingDirectories = async () => [join(workspace, "detached")]
    await expect(
      host.retireIntegratedWorker!({ ...input, stillRetired: () => true }),
    ).rejects.toThrow("daemon shell")
    expect(archived).toBe(false)
    client.shellWorkingDirectories = async () => []
    await expect(
      host.retireIntegratedWorker!({ ...input, stillRetired: () => false }),
    ).rejects.toThrow("current task assignment")
    expect(archived).toBe(false)
    await host.retireIntegratedWorker!({ ...input, stillRetired: () => true })
    expect(archived).toBe(true)

    assignment.policy = JSON.stringify({ agent: input.agentID })
    archived = false
    activateDuringProjectLookup = true
    await expect(
      host.retireIntegratedWorker!({
        projectID: "current-project",
        attemptID: "attempt-1",
        agentID: "lazers-implementor",
        sessionID: "ses_worker",
        workspace,
      }),
    ).rejects.toThrow("unsettled native activity")
    expect(archived).toBe(false)

    busy = false
    activateDuringProjectLookup = false
    projectCanonical = foreignDirectory
    await expect(
      host.retireIntegratedWorker!({
        projectID: "current-project",
        attemptID: "attempt-1",
        agentID: "lazers-implementor",
        sessionID: "ses_worker",
        workspace,
      }),
    ).rejects.toThrow("unsettled native activity")
    expect(archived).toBe(false)

    projectCanonical = projectDirectory
    for (const lookup of [1, 2]) {
      for (const activity of ["input", "form", "permission", "shell", "child", "job"] as const) {
        archived = false
        busy = false
        projectLookups = 0
        injectedActivity = undefined
        activityLookup = lookup
        activityLookupKind = activity
        sessionAtActivityLookup = undefined
        await expect(
          host.retireIntegratedWorker!({
            projectID: "current-project",
            attemptID: "attempt-1",
            agentID: "lazers-implementor",
            sessionID: "ses_worker",
            workspace,
          }),
        ).rejects.toThrow("unsettled native activity")
        expect(sessionAtActivityLookup ?? "").toBe(JSON.stringify(session()))
        expect(archived).toBe(lookup === 2)
      }
    }
  } finally {
    rmSync(projectDirectory, { recursive: true, force: true })
    rmSync(foreignDirectory, { recursive: true, force: true })
  }
})
