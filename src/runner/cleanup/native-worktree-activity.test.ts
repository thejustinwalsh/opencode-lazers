import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin/effect"
import type { TaskRepository } from "../../storage.ts"
import type { NativeInboxClient } from "../native.ts"
import { nativeHost } from "../native.ts"
import { observeNativeWorktreeActivity } from "./native-worktree-activity.ts"

const directory = "/work/adoption"

function activityClient(input: {
  sessions?: Array<{
    id: string
    parentID?: string
    directory: string
    archived?: boolean
  }>
  active?: Record<string, { type: string }>
  activeReads?: () => Record<string, { type: string }>
  loaded?: boolean
  loadedLocations?: string[]
  permissions?: unknown[]
  forms?: unknown[]
  shells?: unknown[]
  shellsByLocation?: Record<string, unknown[]>
  daemonDirectories?: () => string[]
}) {
  const sessions = input.sessions ?? []
  const client = {
    shellWorkingDirectories: async () => input.daemonDirectories?.() ?? [],
    debug: {
      location: {
        list: async () =>
          (input.loadedLocations ?? (input.loaded === false ? [] : [directory])).map(
            (loadedDirectory) => ({ directory: loadedDirectory }),
          ),
      },
    },
    session: {
      list: async ({ directory: requestedDirectory }: { directory: string }) => ({
        data: sessions
          .filter(
            (session) =>
              session.directory === requestedDirectory ||
              session.directory.startsWith(`${requestedDirectory}/`),
          )
          .map((session) => ({
            id: session.id,
            ...(session.parentID ? { parentID: session.parentID } : {}),
            location: { directory: session.directory },
            time: { ...(session.archived ? { archived: 1 } : {}) },
          })),
        cursor: { next: null },
      }),
      active: async () => input.activeReads?.() ?? input.active ?? {},
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = sessions.find((candidate) => candidate.id === sessionID)
        if (!session) throw new Error(`Unknown fixture session ${sessionID}`)
        return {
          id: session.id,
          ...(session.parentID ? { parentID: session.parentID } : {}),
          location: { directory: session.directory },
        }
      },
    },
    permission: {
      request: {
        list: async ({ location }: { location: { directory: string } }) => ({
          location,
          data: input.permissions ?? [],
        }),
      },
    },
    form: {
      list: async ({ location }: { location: { directory: string } }) => ({
        location,
        data: input.forms ?? [],
      }),
    },
    shell: {
      list: async ({ location }: { location: { directory: string } }) => ({
        location,
        data:
          input.shellsByLocation?.[location.directory] ??
          (location.directory === directory ? (input.shells ?? []) : []),
      }),
    },
  }
  return client as unknown as NativeInboxClient
}

const quietWorker = async () => ({
  active: false,
  pendingInput: false,
  pendingPermissions: 0,
  locationPendingPermissions: 0,
  pendingForms: 0,
  locationPendingForms: 0,
  runningShells: 0,
  pendingJobs: 0,
  shellOutputAt: undefined,
})

test("native worktree observation settles only after a stable quiet inventory", async () => {
  expect(await observeNativeWorktreeActivity(activityClient({}), directory, quietWorker)).toEqual({
    state: "settled",
  })

  let reads = 0
  const changing = activityClient({
    activeReads: (): Record<string, { type: string }> =>
      reads++ === 0 ? {} : { ses_worker: { type: "busy" } },
    sessions: [{ id: "ses_worker", directory }],
  })
  const observation = await observeNativeWorktreeActivity(changing, directory, quietWorker)
  expect(observation).toMatchObject({
    state: "unsettled",
    reason: "native worktree activity changed during the final observation",
  })
})

test("native worktree observation blocks active descendants and pending location requests", async () => {
  const descendant = activityClient({
    sessions: [
      { id: "ses_worker", directory },
      { id: "ses_child", parentID: "ses_worker", directory: "/work/other" },
    ],
    active: { ses_child: { type: "busy" } },
  })
  expect(await observeNativeWorktreeActivity(descendant, directory, quietWorker)).toMatchObject({
    state: "unsettled",
    reason: "native session or descendant is active in the worktree",
  })

  const nested = activityClient({
    sessions: [{ id: "ses_nested", directory: `${directory}/nested` }],
    active: { ses_nested: { type: "busy" } },
  })
  expect(await observeNativeWorktreeActivity(nested, directory, quietWorker)).toMatchObject({
    state: "unsettled",
    reason: "native session or descendant is active in the worktree",
  })

  let unrelatedReads = 0
  const unrelated = activityClient({
    sessions: [{ id: "ses_other", directory: "/work/another" }],
    activeReads: (): Record<string, { type: string }> =>
      unrelatedReads++ === 0 ? {} : { ses_other: { type: "busy" } },
  })
  expect(await observeNativeWorktreeActivity(unrelated, directory, quietWorker)).toEqual({
    state: "settled",
  })

  const pendingRequest = activityClient({ permissions: [{ id: "request-1" }] })
  expect(await observeNativeWorktreeActivity(pendingRequest, directory, quietWorker)).toMatchObject(
    {
      state: "unsettled",
      reason: "worktree has pending permission requests",
    },
  )
})

test("native worktree observation blocks pending worker input, forms, shells, and jobs", async () => {
  const session = [{ id: "ses_worker", directory }]
  const activeWorker = await observeNativeWorktreeActivity(
    activityClient({ sessions: session, active: {} }),
    directory,
    async () => ({ ...(await quietWorker()), active: true }),
  )
  expect(activeWorker).toMatchObject({
    state: "unsettled",
    reason: "native worker is active in the worktree",
  })

  const pendingInput = await observeNativeWorktreeActivity(
    activityClient({ sessions: session }),
    directory,
    async () => ({ ...(await quietWorker()), pendingInput: true }),
  )
  expect(pendingInput).toMatchObject({
    state: "unsettled",
    reason: "native session has pending input",
  })

  const pendingForm = await observeNativeWorktreeActivity(
    activityClient({ forms: [{ id: "form-1" }] }),
    directory,
    quietWorker,
  )
  expect(pendingForm).toMatchObject({
    state: "unsettled",
    reason: "worktree has pending forms",
  })

  const runningShell = await observeNativeWorktreeActivity(
    activityClient({
      shells: [
        {
          id: "shell-1",
          status: "running",
          cwd: `${directory}/nested`,
          time: { started: 1 },
        },
      ],
    }),
    directory,
    quietWorker,
  )
  expect(runningShell).toMatchObject({
    state: "unsettled",
    reason: "native shell is running in the worktree",
  })

  const pendingJob = await observeNativeWorktreeActivity(
    activityClient({ sessions: session }),
    directory,
    async () => ({ ...(await quietWorker()), pendingJobs: 1 }),
  )
  expect(pendingJob).toMatchObject({
    state: "unsettled",
    reason: "native session has pending jobs",
  })
})

test("native worktree observation finds shells launched from another loaded location", async () => {
  const origin = "/work/canonical-origin"
  const client = activityClient({
    loadedLocations: [directory, origin],
    shellsByLocation: {
      [origin]: [
        {
          id: "origin-shell",
          status: "running",
          cwd: `${directory}/nested`,
          time: { started: 1 },
        },
      ],
    },
  })
  expect(await observeNativeWorktreeActivity(client, directory, quietWorker)).toMatchObject({
    state: "unsettled",
    reason: "native shell is running in the worktree",
  })

  client.shell.list = async (input) => {
    const directory = input?.location?.directory
    if (typeof directory !== "string") throw new Error("shell location is unavailable")
    const location = { directory }
    if (location.directory === origin) throw new Error("origin shell inventory unavailable")
    return { location, data: [] }
  }
  await expect(observeNativeWorktreeActivity(client, directory, quietWorker)).rejects.toThrow(
    "origin shell inventory unavailable",
  )
})

test("native worktree observation does not infer idleness from unavailable inventory", async () => {
  const client = activityClient({})
  client.session.list = async () => {
    throw new Error("native session listing unavailable")
  }
  await expect(observeNativeWorktreeActivity(client, directory, quietWorker)).rejects.toThrow(
    "native session listing unavailable",
  )

  const oldClient = activityClient({ loaded: false })
  delete oldClient.shellWorkingDirectories
  await expect(observeNativeWorktreeActivity(oldClient, directory, quietWorker)).rejects.toThrow(
    "Native daemon shell directory inventory is unavailable",
  )
})

test("a cross-location shell can use a symlink to enter the owned checkout", async () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-shell-cwd-"))
  try {
    const workspace = join(root, "workspace")
    const origin = join(root, "origin")
    const alias = join(origin, "alias")
    mkdirSync(join(workspace, "nested"), { recursive: true })
    mkdirSync(origin)
    symlinkSync(workspace, alias, "junction")
    const client = activityClient({
      loadedLocations: [origin],
      shellsByLocation: {
        [origin]: [
          {
            id: "aliased-shell",
            status: "running",
            cwd: join(alias, "nested"),
            time: { started: 1 },
          },
        ],
      },
    })
    expect(await observeNativeWorktreeActivity(client, workspace, quietWorker)).toMatchObject({
      state: "unsettled",
      reason: "native shell is running in the worktree",
    })
    const evictedOrigin = activityClient({
      loaded: false,
      daemonDirectories: () => [join(alias, "nested")],
    })
    expect(await observeNativeWorktreeActivity(evictedOrigin, workspace, quietWorker)).toEqual({
      state: "unsettled",
      reason: "native daemon shell is running in the worktree",
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("held cleanup observes daemon cwd without a loaded origin, including on the final sample", async () => {
  let directories = [join(directory, "nested")]
  let reads = 0
  const client = activityClient({
    loaded: false,
    daemonDirectories: () => {
      reads++
      return directories
    },
  })
  client.shell.list = async () => {
    throw new Error("do not load an evicted location")
  }
  expect(await observeNativeWorktreeActivity(client, directory, quietWorker)).toEqual({
    state: "unsettled",
    reason: "native daemon shell is running in the worktree",
  })
  expect(reads).toBe(2)
  directories = []
  expect(await observeNativeWorktreeActivity(client, directory, quietWorker)).toEqual({
    state: "settled",
  })
  expect(reads).toBe(4)
  client.shellWorkingDirectories = async () => (++reads === 5 ? [] : [directory])
  expect(await observeNativeWorktreeActivity(client, directory, quietWorker)).toEqual({
    state: "unsettled",
    reason: "native worktree activity changed during the final observation",
  })
  expect(reads).toBe(6)
})

test("native worktree observation refuses a service identity change during daemon readback", async () => {
  let pid = 42
  let reads = 0
  const client = activityClient({ loaded: false })
  client.server = {
    info: async () => ({ pid, version: "fixture", paths: { tmp: "/tmp" }, urls: [] }),
  }
  client.shellWorkingDirectories = async () => {
    if (++reads === 2) pid = 43
    return []
  }
  const host = nativeHost({ app: { version: "fixture" } } as Plugin.Context, {} as TaskRepository, {
    discover: async () => ({ url: "https://opencode.localhost", auth: undefined }),
    make: () => client,
    processID: () => 42,
  })
  await expect(host.observeWorktreeActivity!(directory)).rejects.toThrow("not this OpenCode host")
  expect(reads).toBe(2)
  await expect(host.observeWorktreeActivity!(directory)).rejects.toThrow("not this OpenCode host")
  expect(reads).toBe(2)
})
