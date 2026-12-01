import type { Database } from "bun:sqlite"
import type { TaskRepository } from "../../storage.ts"
import type { ManagedUsageIndexReader } from "../../models/managed-usage-valuation.ts"
import { valueOwnedOperation } from "../../models/operation-valuation.ts"
import { readOwnedOperation } from "../../managed-usage/owned-operation.ts"
import { fingerprint } from "../../identity.ts"
import { reportSourceIncludesNotices, taskNoticeBindings } from "./accounting-notices.ts"
import { ownedTaskReviews } from "./accounting-review.ts"
import { graphSource } from "./accounting-graph.ts"
import { saveSource } from "./accounting-sources.ts"

export async function refreshTaskChecksAndReviews(
  repository: TaskRepository,
  taskID: string,
  projectKey: string,
  readIndex: ManagedUsageIndexReader,
  signal: AbortSignal,
  at: number,
) {
  const project = repository.projectDirectory
  const { sessions } = repository.read((db) => ownedTaskReviews(db, taskID, project))
  for (const { operation } of sessions) {
    const read = repository.read((db) => readOwnedOperation(db, project, operation))
    const value = await valueOwnedOperation(read, readIndex, signal)
    saveSource(repository, projectKey, { operation, taskID, category: "work" }, value, at)
  }
  const { input, value } = repository.read((db) => graphSource(db, taskID, projectKey))
  saveSource(repository, projectKey, input, value, at)
  return sessions
}

function savedOperation(db: Database, projectKey: string, operationID: string) {
  return db
    .query<{ operation: string; measurement: string }, [string, string]>(
      `SELECT json_extract(s.source_json,'$.input.operation') AS operation,
      json_extract(s.source_json,'$.source.measurement') AS measurement
     FROM gambit_economic_current c JOIN gambit_economic_sources s ON c.sequence=s.sequence
     WHERE c.project_key=? AND c.operation_key=?`,
    )
    .get(projectKey, operationID)
}

export function unattributedWork(
  db: Database,
  taskID: string,
  project: string,
  projectKey: string,
) {
  const scope = taskNoticeBindings(db, taskID, project)
  const notices =
    scope.unresolved ||
    [...scope.targets].some(
      ([sessionID, bindings]) =>
        !reportSourceIncludesNotices(db, projectKey, taskID, sessionID, bindings),
    )
  const reviews = ownedTaskReviews(db, taskID, project)
  const reviewGap =
    reviews.missing ||
    reviews.sessions.some(({ operation }) => {
      const saved = savedOperation(db, projectKey, operation.id)
      return !saved || fingerprint(JSON.parse(saved.operation)) !== fingerprint(operation)
    })
  const graph = graphSource(db, taskID, projectKey)
  const graphGap =
    savedOperation(db, projectKey, graph.input.operation.id)?.measurement !==
    graph.value.source.measurement
  const attempts =
    db
      .query<{ n: number }, [string]>(
        `SELECT EXISTS(SELECT 1 FROM runner_attempts WHERE task_id=? LIMIT 1 OFFSET 32) AS n`,
      )
      .get(taskID)!.n !== 0
  return {
    paidWork: notices || reviewGap || attempts,
    activeEffort: notices || reviewGap || attempts || graphGap,
    facts: { notices, reviewGap, graphGap, attempts },
  }
}
