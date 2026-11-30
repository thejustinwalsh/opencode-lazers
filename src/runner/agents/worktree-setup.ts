import { Effect, Exit, Scope } from "effect"
import { AbsolutePath } from "@opencode/schema/schema"
import type { Session } from "@opencode/schema/session"
import type { Plugin } from "@opencode/plugin/effect"
import { dirname } from "node:path"
import { realpathSync } from "node:fs"
import {
  canonicalNativeAgents,
  projectCanonicalWorkerAgents,
  requireCanonicalWorkerAgent,
  workerDefinitionMismatches,
} from "./native.ts"
import type { NativeWorkerAgentDefinition } from "./native.ts"
import type { TaskRepository } from "../../storage.ts"
import { canonicalProjectWorktreeParent } from "../workspace-location.ts"

type Location = {
  ctx: Plugin.Context
  scope: Scope.Scope
  overlay?: Scope.Closeable
}

/** A capability of the existing project core; registration lifetime belongs to the native location. */
export class WorkerAgentWorktreeSetup {
  private readonly locations = new Map<string, Location>()

  register(ctx: Plugin.Context) {
    const locations = this.locations
    return Effect.gen(function* () {
      const location = { ctx, scope: yield* Scope.Scope }
      const directory = String(ctx.location.directory)
      locations.set(directory, location)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (locations.get(directory) === location) locations.delete(directory)
        }),
      )
    })
  }

  /** Install after native location config, not during the package's early setup transform. */
  async apply(
    directory: string,
    projectID: string,
    sessionID: string,
    readCanonical: () => Promise<NativeWorkerAgentDefinition>,
    confirmAssignment: () => boolean,
  ) {
    const location = await this.readyLocation(directory, projectID)
    const { ctx, scope } = location
    const previous = location.overlay
    let next: Scope.Closeable | undefined
    try {
      const definition = await readCanonical()
      const mismatches = async () =>
        workerDefinitionMismatches(
          definition,
          (await canonicalNativeAgents(ctx, directory)).find((agent) => agent.id === definition.id),
        )
      const drift = await mismatches()
      if (previous || drift.length)
        await assertNoOtherAgentSession(ctx, directory, sessionID, definition.id)
      if (!confirmAssignment() || this.locations.get(directory) !== location)
        throw new Error("The assigned worker or its native location changed during setup")
      if (!drift.length) return
      next = await Effect.runPromise(Scope.fork(scope))
      await Effect.runPromise(
        ctx.agent
          .transform((editor) => projectCanonicalWorkerAgents(editor, [definition]))
          .pipe(Effect.provideService(Scope.Scope, next)),
      )
      const after = await mismatches()
      if (after.length) throw new Error(`Native readback still differs (${after.join(", ")})`)
      location.overlay = next
    } catch (error) {
      delete location.overlay
      if (next) await Effect.runPromise(Scope.close(next, Exit.void))
      throw error
    } finally {
      if (previous && location.overlay !== previous)
        await Effect.runPromise(Scope.close(previous, Exit.void))
    }
  }

  private async readyLocation(directory: string, projectID: string) {
    // Moving a session and reading agents can boot a cold location before its post-config
    // plugin phase finishes. Public inventory is published after native registration.
    const deadline = Date.now() + 10_000
    do {
      const location = this.locations.get(directory)
      if (location) {
        if (location.ctx.location.project.id !== projectID)
          throw new Error("The worktree setup capability belongs to another native project")
        const { data } = await Effect.runPromise(location.ctx.plugin.list())
        if (
          this.locations.get(directory) === location &&
          data.some(
            (plugin) => plugin.id === "opencode.config.agent" && plugin.state.status === "active",
          )
        )
          return location
      }
      await Bun.sleep(50)
    } while (Date.now() < deadline)
    throw new Error("The assigned worktree's native agent setup did not become ready")
  }
}

type Assignment = { attemptID: string; sessionID: string; directory: string }

function hasOwnedWorktree(repository: TaskRepository, assignment: Assignment, agentID: string) {
  if (
    dirname(realpathSync(assignment.directory)) !==
    canonicalProjectWorktreeParent(repository.projectDirectory)
  )
    return false
  // WorkerPreparation already proved the current startup/recovery receipt. Check the
  // exact live assignment again here before changing the native worktree registry.
  return repository.read((db) =>
    Boolean(
      db
        .query(
          `
      SELECT 1 FROM runner_attempts a
      JOIN runner_plans p ON p.id=a.plan_id AND p.project_directory=a.project_directory
      WHERE a.id=? AND a.session_id=? AND a.workspace=? AND a.project_directory=?
        AND a.state='preparing' AND json_extract(a.policy,'$.workspaceMode')='isolated'
        AND json_extract(a.policy,'$.agent')=? AND p.state='running'
      LIMIT 1
    `,
        )
        .get(
          assignment.attemptID,
          assignment.sessionID,
          assignment.directory,
          repository.projectDirectory,
          agentID,
        ),
    ),
  )
}

/** Use only the recorded native resource; never edit config files to win native precedence. */
export async function prepareNativeWorkerDefinition(
  ctx: Plugin.Context,
  repository: TaskRepository,
  setup: WorkerAgentWorktreeSetup | undefined,
  assignment: Assignment,
  agentID: string,
) {
  const readCanonical = () => requireCanonicalWorkerAgent(ctx, agentID, repository.projectDirectory)
  const { directory, sessionID } = assignment
  if (directory === repository.projectDirectory) {
    await readCanonical()
    return
  }
  try {
    // Explicitly load the assigned location. This is preparation for a prompt, not observation.
    const local = (await canonicalNativeAgents(ctx, directory)).find(
      (agent) => agent.id === agentID,
    )
    const owns = () => hasOwnedWorktree(repository, assignment, agentID)
    if (!setup || !owns()) {
      if (!workerDefinitionMismatches(await readCanonical(), local).length) return
      throw new Error("No owned isolated worktree setup is available for this attempt")
    }
    const projectID = ctx.location.project.id
    const native = await Effect.runPromise(ctx.worktree.list({ projectID }))
    if (!native.some((entry) => entry.directory === directory))
      throw new Error("The assigned worktree is not registered with this native project")
    await setup.apply(directory, projectID, sessionID, readCanonical, owns)
  } catch (error) {
    throw new Error(
      `Cannot inherit native worker agent "${agentID}" at ${directory}: ${error instanceof Error ? error.message : String(error)}. No worker prompt was sent. Reconcile after restoring the owned worktree or schedule new work in the canonical checkout.`,
      { cause: error },
    )
  }
}

async function assertNoOtherAgentSession(
  ctx: Plugin.Context,
  directory: string,
  sessionID: string,
  agentID: string,
) {
  let cursor: Session.ListCursor | undefined
  do {
    const page = await Effect.runPromise(
      ctx.session.list({
        directory: AbsolutePath.make(directory),
        archived: false,
        limit: 100,
        cursor,
      }),
    )
    if (
      page.data.some(
        (session) =>
          session.id !== sessionID &&
          session.location.directory === directory &&
          session.agent === agentID,
      )
    )
      throw new Error(
        `Native worker agent "${agentID}" is already used by another session in the assigned worktree`,
      )
    cursor = page.cursor.next
  } while (cursor)
}
