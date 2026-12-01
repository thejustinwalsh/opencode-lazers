import { writeHostSession, ensureHostSessionStateSchema } from "../../src/host-sessions/state.ts"
import { ensureNativeCallDisplaySchema } from "../../src/progress/native-call-display.ts"
import { ensureTranscriptMetaSchema } from "../../src/transcript-meta/schema.ts"
import { registerProject } from "../../src/project-key.ts"
import { resolveOperatorScope } from "../../src/projects/operator-access.ts"
import { insertTask, openFixture, submitPlan } from "../../src/tasks/schedule/fixture.ts"
import { createStreamsService } from "../../src/streams/rpc.ts"
import { readerPool } from "../../src/streams/pool.ts"
import type { RadarConnection } from "../../src/radar/surface-binding.ts"
import "../../src/streams/sources/index.ts"

export async function operatorRadar() {
  const fixture = openFixture("/dashboard/radar")
  const repository = fixture.repository
  const directory = repository.projectDirectory
  const secondDirectory = "/dashboard/other"
  const directories = [directory]
  const project = await registerProject(repository, { directory, opencodeProjectID: "radar" })
  ensureHostSessionStateSchema(repository)
  ensureNativeCallDisplaySchema(repository)
  ensureTranscriptMetaSchema(repository)
  const pool = readerPool(repository.path, { workers: 1 })
  const opened = new Map<
    string,
    { epoch: string; source: string; window: number; filter: unknown }
  >()
  const service = createStreamsService({
    changed: () => {},
    pool,
    context: {
      projectID: "radar",
      projectDirectory: directory,
      projectIds: (id) => [id],
      read: (run) => repository.read(run),
      assertRead: () => Promise.reject(new Error("No native session can authorize Dashboard")),
    },
    resolveOperatorScope: (target) => resolveOperatorScope(repository, target, () => directories),
  })
  const target = { kind: "project", key: project.key, directory } as const
  const now = Date.now() - 20_000
  const connection = (epoch: string, allProjects = false): RadarConnection => ({
    key: epoch,
    projectDirectory: directory,
    allProjects,
    transport: (signal) => ({
      async open(request) {
        const frame = await service.openOperator(
          request,
          allProjects ? { kind: "all" } : target,
          signal,
        )
        opened.set(request.stream, { ...request, epoch })
        return frame
      },
      slide: (stream, delta) => service.slide({ stream, delta }),
      seek: (stream, anchor) => service.seek({ stream, anchor }),
      read: async (stream) => service.read({ stream }),
      touch: async (stream) => service.touch({ stream }),
      close: async (stream) => {
        service.close({ stream })
        opened.delete(stream)
      },
      onChanged: () => () => {},
    }),
  })
  const seedSessions = (kind: "architect" | "worker", from: number, count: number) => {
    const indexes = Array.from({ length: count }, (_, i) => from + i)
    const tasks = kind === "worker" ? indexes.map((i) => insertTask(repository, `radar-${i}`)) : []
    const plan = tasks.length ? submitPlan(fixture, `radar-${from}`, tasks) : null
    repository.atomic((db) => {
      for (const [offset, i] of indexes.entries()) {
        const id = `${kind}-${i}`
        if (plan)
          db.query(
            `INSERT INTO runner_attempts
             (id, plan_id, project_directory, task_id, number, session_id, message_id, workspace,
              base_commit, policy, state, started_at)
             VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, '{}', 'running', ?)`,
          ).run(
            `attempt-${i}`,
            plan,
            directory,
            tasks[offset]!,
            id,
            `message-${i}`,
            directory,
            "a".repeat(40),
            now + i,
          )
        const updatedAt = now + i + (kind === "architect" ? 10_000 : 0)
        writeHostSession(
          db,
          directory,
          "radar",
          id,
          {
            id,
            projectID: "radar",
            title: id,
            parentID: null,
            agent: kind === "worker" ? "worker" : "architect",
            directory,
            archived: false,
            busy: kind === "worker",
            outcome: null,
            model: null,
            tokensIn: null,
            tokensOut: null,
            tokensReasoning: null,
            tokensCacheRead: null,
            tokensCacheWrite: null,
            createdAt: now,
            updatedAt,
          },
          undefined,
          updatedAt,
        )
      }
    })
  }
  return {
    connection,
    opened,
    seedSessions,
    service,
    secondDirectory,
    async addDuplicate(id: string) {
      await registerProject(repository, { directory: secondDirectory, opencodeProjectID: "other" })
      directories.push(secondDirectory)
      repository.atomic((db) => {
        db.query(
          `INSERT INTO host_session_state
           (project_directory, session_id, role, agent, title, busy, pending_input,
            pending_permissions, pending_forms, archived, updated_at, host_updated_at)
           VALUES (?, ?, 'architect', 'architect', 'Other checkout', 1, 0, 0, 0, 0, ?, ?)`,
        ).run(secondDirectory, id, now + 12_000, now + 12_000)
      })
    },
    async dispose() {
      service.dispose()
      await pool.close()
      fixture.close()
    },
  }
}
