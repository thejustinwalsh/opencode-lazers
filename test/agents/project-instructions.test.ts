import { afterEach, expect, spyOn, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { registerProject, resetProjectAliasCache } from "../../src/project-key.ts"
import { TaskRepository } from "../../src/storage.ts"
import { writeProjectAgentSupplement } from "../../src/projects/agent-instructions/store.ts"
import {
  projectAgentSupplementInstructionKey,
  registerProjectAgentInstructionDelivery,
} from "../../src/projects/agent-instructions/delivery.ts"

type PromptHook = (prompt: { sessionID: Session.ID }) => Effect.Effect<void>

const cleanups: (() => void)[] = []
afterEach(() => {
  resetProjectAliasCache()
  for (const cleanup of cleanups.splice(0)) cleanup()
})

test("prompt admission refreshes one canonical-project keyed entry and clear preserves other keys", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lazers-agent-instruction-delivery-"))
  const projectDirectory = join(directory, "canonical")
  const repository = new TaskRepository(join(directory, "tasks.sqlite"), projectDirectory)
  cleanups.push(() => {
    repository.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const { key } = await registerProject(repository, {
    directory: projectDirectory,
    opencodeProjectID: "project-a",
  })
  const workerID = Session.ID.make("ses_agent_worktree")
  const foreignID = Session.ID.make("ses_agent_foreign")
  const entries = new Map<string, Map<string, string>>([
    [String(workerID), new Map([["native-project-instruction", "Keep this entry."]])],
    [String(foreignID), new Map()],
  ])
  let workerProjectID = "project-a"
  let hook: PromptHook | undefined
  const ctx = {
    session: {
      hook: (name: string, callback: PromptHook) => {
        if (name === "prompt") hook = callback
        return Effect.void
      },
      get: ({ sessionID }: { sessionID: Session.ID }) =>
        Effect.succeed({
          id: sessionID,
          projectID: String(sessionID) === String(workerID) ? workerProjectID : "project-b",
          agent: "lazers-implementor",
          location: {
            directory:
              String(sessionID) === String(workerID)
                ? join(`${projectDirectory}.worktrees`, "attempt")
                : join(directory, "foreign"),
          },
        }),
      instructions: {
        entry: {
          list: ({ sessionID }: { sessionID: Session.ID }) =>
            Effect.succeed(
              [...(entries.get(String(sessionID)) ?? new Map())].map(([key, value]) => ({
                key,
                value,
              })),
            ),
          put: ({ sessionID, key, value }: { sessionID: Session.ID; key: string; value: string }) =>
            Effect.sync(() => {
              const current = entries.get(String(sessionID)) ?? new Map()
              current.set(key, value)
              entries.set(String(sessionID), current)
            }),
          remove: ({ sessionID, key }: { sessionID: Session.ID; key: string }) =>
            Effect.sync(() => {
              entries.get(String(sessionID))?.delete(key)
            }),
        },
      },
    },
  } as unknown as Pick<Plugin.Context, "session">
  await Effect.runPromise(
    Effect.scoped(registerProjectAgentInstructionDelivery(ctx, repository, "project-a")),
  )
  const admitted = hook
  if (!admitted) throw new Error("Prompt hook was not registered")

  writeProjectAgentSupplement(repository, {
    projectKey: key,
    agentID: "lazers-implementor",
    expectedRevision: 0,
    instructions: "Prefer a narrow patch.",
  })
  await Effect.runPromise(admitted({ sessionID: workerID }))
  expect(entries.get(String(workerID))?.get(projectAgentSupplementInstructionKey)).toContain(
    "Prefer a narrow patch.",
  )
  expect(entries.get(String(workerID))?.get("native-project-instruction")).toBe("Keep this entry.")

  writeProjectAgentSupplement(repository, {
    projectKey: key,
    agentID: "lazers-implementor",
    expectedRevision: 1,
    instructions: "Keep verification focused.",
  })
  await Effect.runPromise(admitted({ sessionID: workerID }))
  expect(entries.get(String(workerID))?.size).toBe(2)
  expect(entries.get(String(workerID))?.get(projectAgentSupplementInstructionKey)).toContain(
    "Keep verification focused.",
  )
  expect(entries.get(String(workerID))?.get(projectAgentSupplementInstructionKey)).not.toContain(
    "Prefer a narrow patch.",
  )

  writeProjectAgentSupplement(repository, {
    projectKey: key,
    agentID: "lazers-implementor",
    expectedRevision: 2,
    instructions: null,
  })
  await Effect.runPromise(admitted({ sessionID: workerID }))
  expect(entries.get(String(workerID))).toEqual(
    new Map([["native-project-instruction", "Keep this entry."]]),
  )

  workerProjectID = "project-b"
  await Effect.runPromise(admitted({ sessionID: foreignID }))
  expect(entries.get(String(foreignID))).toEqual(new Map())
})

test.each(["host read", "stored row"] as const)(
  "%s failure is reported without blocking this or the next prompt",
  async (failure) => {
    const directory = mkdtempSync(join(tmpdir(), "lazers-agent-delivery-failure-"))
    const repository = new TaskRepository(join(directory, "tasks.sqlite"), directory)
    cleanups.push(() => {
      repository.close()
      rmSync(directory, { recursive: true, force: true })
    })
    const { key } = await registerProject(repository, {
      directory,
      opencodeProjectID: "project-a",
    })
    if (failure === "stored row")
      repository.atomic((db) =>
        db
          .query("INSERT INTO lazers_settings(scope,name,value,updated_at) VALUES(?,?,?,?)")
          .run(key, "agentInstructions:architect", "unreadable", Date.now()),
      )
    let failHost = failure === "host read"
    let hook: PromptHook | undefined
    const ctx = {
      session: {
        hook: (name: string, callback: PromptHook) => {
          if (name === "prompt") hook = callback
          return Effect.void
        },
        get: () =>
          Effect.sync(() => {
            if (failHost) throw new Error("Host session read failed")
            return {
              projectID: "project-a",
              agent: "architect",
              location: { directory },
            }
          }),
        instructions: { entry: { list: () => Effect.succeed([]) } },
      },
    } as unknown as Pick<Plugin.Context, "session">
    const warning = spyOn(console, "warn").mockImplementation(() => {})
    cleanups.push(() => warning.mockRestore())
    await Effect.runPromise(
      Effect.scoped(registerProjectAgentInstructionDelivery(ctx, repository, "project-a")),
    )
    if (!hook) throw new Error("Prompt hook was not registered")
    await Effect.runPromise(hook({ sessionID: Session.ID.make("ses_delivery_failure") }))
    expect(warning).toHaveBeenCalledTimes(1)
    failHost = false
    repository.atomic((db) =>
      db
        .query("DELETE FROM lazers_settings WHERE scope=? AND name=?")
        .run(key, "agentInstructions:architect"),
    )
    await Effect.runPromise(hook({ sessionID: Session.ID.make("ses_delivery_failure") }))
    expect(warning).toHaveBeenCalledTimes(1)
  },
)
