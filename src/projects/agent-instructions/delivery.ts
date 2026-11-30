import type { Plugin } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { projectCurrentSupplement } from "../../agents/supplement-request.ts"
import { processShared } from "../../core/process-shared.ts"
import { guidanceLedgerFor } from "../../guidance/index.ts"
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
  const guidanceLedger = guidanceLedgerFor(repository)
  async function currentForSession(sessionID: Session.ID, agentID?: string) {
    const info = await Effect.runPromise(ctx.session.get({ sessionID }))
    let projectKey = projectKeyOfDirectory(repository, repository.projectDirectory)
    if (!projectKey)
      projectKey = (
        await registerProject(repository, {
          directory: repository.projectDirectory,
          opencodeProjectID: projectID,
        })
      ).key
    if (!belongsToProject(info, repository, projectID, projectKey)) return
    const agent = agentID ?? info.agent
    if (!agent) return
    const supplement = readProjectAgentSupplement(repository, projectKey, agent)
    return {
      supplement,
      value:
        supplement.instructions === null
          ? null
          : supplementText(agent, supplement.revision, supplement.instructions),
    }
  }
  const promptRegistration = ctx.session.hook("prompt", (prompt) =>
    Effect.promise(() =>
      queueForSession(String(prompt.sessionID), async () => {
        const sessionID = Session.ID.make(String(prompt.sessionID))
        const current = await currentForSession(sessionID)
        if (!current) return
        const entries = await Effect.runPromise(ctx.session.instructions.entry.list({ sessionID }))
        const existing = entries.find((entry) => entry.key === projectAgentSupplementInstructionKey)
        if (current.value === null) {
          if (existing)
            await Effect.runPromise(
              ctx.session.instructions.entry.remove({
                sessionID,
                key: projectAgentSupplementInstructionKey,
              }),
            )
          return
        }
        const value = current.value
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
  return Effect.gen(function* () {
    yield* promptRegistration
    for (const kind of ["context", "generate", "compaction"] as const)
      yield* ctx.session.hook(kind, (request) =>
        Effect.promise(async () => {
          try {
            // A compaction replaces the native context. Clear only delivery metadata for that
            // session so the next outcome/tool result carries the runbook into the new context.
            if (kind === "compaction") guidanceLedger.clearSession(String(request.sessionID))
            const current = await currentForSession(request.sessionID, request.agent)
            if (!current) return
            projectCurrentSupplement(
              request.system,
              `api/${projectAgentSupplementInstructionKey}`,
              current.value,
            )
          } catch (error) {
            console.warn(
              "[lazers] Project agent instructions could not be projected; continuing request",
              safeError(error, privacyStats()),
            )
          }
        }),
      )
  })
}
