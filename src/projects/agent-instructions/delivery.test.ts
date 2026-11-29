import { afterEach, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { registerProject, resetProjectAliasCache } from "../../project-key.ts"
import { TaskRepository } from "../../storage.ts"
import { writeProjectAgentSupplement } from "./store.ts"
import {
  projectAgentSupplementInstructionKey,
  registerProjectAgentInstructionDelivery,
} from "./delivery.ts"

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
      hook: (_name: string, callback: PromptHook) => {
        hook = callback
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
