import type { Plugin } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { processShared } from "../../core/process-shared.ts"
import { registerProject, sameProject } from "../../project-key.ts"
import { privacyStats, safeError } from "../../trajectory/privacy.ts"
import type { TaskRepository } from "../../storage.ts"
import { projectKeyOfDirectory } from "../settings.ts"
import { readProjectAgentSupplement } from "./store.ts"

/** Stable keyed entry: one slot per session, updated in place instead of appended. */
export const projectAgentSupplementInstructionKey = "lazers-project-agent-supplement"

const queues = processShared(
  "project-agent-instructions.prompt-queue",
  () => new Map<string, Promise<void>>(),
)

function queueForSession(sessionID: string, run: () => Promise<void>): Promise<void> {
  const previous = queues.get(sessionID) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(run)
  queues.set(sessionID, next)
  void next.then(
    () => {
      if (queues.get(sessionID) === next) queues.delete(sessionID)
    },
    () => {
      if (queues.get(sessionID) === next) queues.delete(sessionID)
    },
  )
  return next
}

function belongsToProject(
  info: { projectID: string; location: { directory: string } },
  repository: TaskRepository,
  projectID: string,
  projectKey: string,
): boolean {
  if (sameProject(info.projectID, projectID)) return true
  return projectKeyOfDirectory(repository, info.location.directory) === projectKey
}

function supplementText(agentID: string, revision: number, instructions: string): string {
  return [
    `## Project-specific supplemental instructions for ${agentID} (revision ${revision})`,
    "",
    instructions,
  ].join("\n")
}

/**
 * Refreshes the one keyed project supplement immediately before each prompt. The project key comes
 * from the canonical project checkout, not from the worker's worktree directory.
 */
export function registerProjectAgentInstructionDelivery(
  ctx: Pick<Plugin.Context, "session">,
  repository: TaskRepository,
  projectID: string,
) {
  return ctx.session.hook("prompt", (prompt) =>
    Effect.promise(() =>
      queueForSession(String(prompt.sessionID), async () => {
        const sessionID = Session.ID.make(String(prompt.sessionID))
        const info = await Effect.runPromise(ctx.session.get({ sessionID }))
        let projectKey = projectKeyOfDirectory(repository, repository.projectDirectory)
        if (!projectKey) {
          projectKey = (
            await registerProject(repository, {
              directory: repository.projectDirectory,
              opencodeProjectID: projectID,
            })
          ).key
        }
        if (!belongsToProject(info, repository, projectID, projectKey)) return

        const agentID = info.agent
        if (!agentID) return
        const supplement = readProjectAgentSupplement(repository, projectKey, agentID)
        const entries = await Effect.runPromise(ctx.session.instructions.entry.list({ sessionID }))
        const existing = entries.find((entry) => entry.key === projectAgentSupplementInstructionKey)
        if (supplement.instructions === null) {
          if (existing)
            await Effect.runPromise(
              ctx.session.instructions.entry.remove({
                sessionID,
                key: projectAgentSupplementInstructionKey,
              }),
            )
          return
        }
        const value = supplementText(agentID, supplement.revision, supplement.instructions)
        if (existing?.value === value) return
        await Effect.runPromise(
          ctx.session.instructions.entry.put({
            sessionID,
            key: projectAgentSupplementInstructionKey,
            value,
          }),
        )
      }).catch((error: unknown) => {
        console.warn(
          "[lazers] Project agent instructions could not be refreshed; continuing prompt",
          safeError(error, privacyStats()),
        )
      }),
    ),
  )
}
