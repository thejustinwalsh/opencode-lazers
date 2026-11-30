import type { Database } from "bun:sqlite"
import { z } from "zod"
import { ModelMappingSubject, ModelMappingSubjectKind } from "./agent-ids.ts"
import { ensureModelAssignmentViewSchema } from "./assignment-view.ts"
import type { TaskRepository } from "../storage.ts"
import {
  ModelMappingRecordSchema,
  ModelMappingTargetInputSchema,
  ModelMappingToolInput,
  ModelMappingUpdateSchema,
  mappingSubjectKind,
} from "./mapping-schema.ts"
import type { ModelMappingRecord, ModelMappingTargetInput } from "./mapping-schema.ts"

type MappingKey = {
  scope: ModelMappingTargetInput["scope"]
  projectDirectory: string
  taskID: string
  persona: ModelMappingSubject
  subjectKind: ModelMappingSubjectKind
}

export type ModelMappingLayers = {
  task: ModelMappingRecord | null
  project: ModelMappingRecord | null
  shared: ModelMappingRecord | null
}

export type ModelMappingWrite =
  | { status: "updated"; mapping: ModelMappingRecord }
  | {
      status: "conflict"
      expectedRevision: number
      currentRevision: number
      current: ModelMappingRecord | null
    }

function decode(payload: string): ModelMappingRecord {
  return ModelMappingRecordSchema.parse(JSON.parse(payload))
}

function keyFor(
  target: ModelMappingTargetInput,
  projectDirectory: string,
  persona: ModelMappingSubject,
  subjectKind: ModelMappingSubjectKind,
): MappingKey {
  const subject = { persona, subjectKind }
  switch (target.scope) {
    case "shared":
      return { scope: "shared", projectDirectory: "", taskID: "", ...subject }
    case "project":
      return { scope: "project", projectDirectory, taskID: "", ...subject }
    case "task":
      return { scope: "task", projectDirectory, taskID: target.taskID, ...subject }
  }
}

function storedTarget(target: ModelMappingTargetInput, projectDirectory: string) {
  switch (target.scope) {
    case "shared":
      return { scope: "shared" as const }
    case "project":
      return { scope: "project" as const, projectDirectory }
    case "task":
      return { scope: "task" as const, projectDirectory, taskID: target.taskID }
  }
}

const bind = (key: MappingKey): [string, string, string, string, string] => [
  key.scope,
  key.projectDirectory,
  key.taskID,
  key.persona,
  key.subjectKind,
]
const KEY = "scope=? AND project_directory=? AND task_id=? AND persona=? AND subject_kind=?"

function currentIn(db: Database, key: MappingKey): ModelMappingRecord | null {
  const row = db
    .query<{ payload: string }, ReturnType<typeof bind>>(
      `SELECT payload FROM model_mappings
       WHERE ${KEY}
       ORDER BY revision DESC LIMIT 1`,
    )
    .get(...bind(key))
  return row ? decode(row.payload) : null
}

/**
 * Versioned persona and agent routes; this store never changes task or runner state. The
 * subject column holds a persona (`ui`) or an agent id (`architect`); an agent route is never
 * task-scoped.
 */
export class ModelMappingStore {
  constructor(readonly repository: TaskRepository) {}

  /** Reads use a deferred transaction after checking the mapping schema generation. */
  private view<T>(run: (db: Database) => T): T {
    ensureModelAssignmentViewSchema(this.repository)
    return this.repository.read(run)
  }

  /** GUI path: guarded by the revision the editor last read. */
  update(input: unknown): ModelMappingWrite {
    const update = ModelMappingUpdateSchema.parse(input)
    return this.write(update, update.expectedRevision)
  }

  /** Model-tool path: writes against whatever is current; last write wins and history keeps both. */
  overwrite(input: unknown): ModelMappingWrite {
    const update = ModelMappingToolInput.parse(input)
    // The guard is absent, so the placeholder revision is never compared.
    return this.write({ ...update, expectedRevision: 0 }, undefined)
  }

  private write(
    update: ReturnType<typeof ModelMappingUpdateSchema.parse>,
    guard: number | undefined,
  ): ModelMappingWrite {
    const kind = mappingSubjectKind(update.persona, update.subjectKind)
    if (kind === "native-agent" && update.target.scope === "task")
      throw new Error("An agent route is not task-scoped")
    const key = keyFor(update.target, this.repository.projectDirectory, update.persona, kind)

    ensureModelAssignmentViewSchema(this.repository)
    return this.repository.atomic((db) => {
      const current = currentIn(db, key)
      const currentRevision = current?.revision ?? 0
      if (guard !== undefined && currentRevision !== guard)
        return {
          status: "conflict" as const,
          expectedRevision: guard!,
          currentRevision,
          current,
        }

      const mapping = ModelMappingRecordSchema.parse({
        schemaVersion: 1,
        target: storedTarget(update.target, this.repository.projectDirectory),
        persona: update.persona,
        ...(update.subjectKind ? { subjectKind: update.subjectKind } : {}),
        revision: currentRevision + 1,
        route: update.route,
        updatedAt: Date.now(),
      })
      db.query(
        `INSERT INTO model_mappings
         (scope,project_directory,task_id,persona,subject_kind,revision,payload) VALUES(?,?,?,?,?,?,?)`,
      ).run(...bind(key), mapping.revision, JSON.stringify(mapping))
      return { status: "updated" as const, mapping }
    })
  }

  private selection(targetInput: unknown, personaInput: unknown, kind?: ModelMappingSubjectKind) {
    const persona = ModelMappingSubject.parse(personaInput)
    return keyFor(
      ModelMappingTargetInputSchema.parse(targetInput),
      this.repository.projectDirectory,
      persona,
      mappingSubjectKind(persona, kind),
    )
  }

  current(
    targetInput: unknown,
    personaInput: unknown,
    kind?: ModelMappingSubjectKind,
  ): ModelMappingRecord | null {
    const key = this.selection(targetInput, personaInput, kind)
    return this.view((db) => currentIn(db, key))
  }

  history(
    targetInput: unknown,
    personaInput: unknown,
    kind?: ModelMappingSubjectKind,
  ): ModelMappingRecord[] {
    const key = this.selection(targetInput, personaInput, kind)
    return this.view((db) =>
      db
        .query<{ payload: string }, ReturnType<typeof bind>>(
          `SELECT payload FROM model_mappings
           WHERE ${KEY}
           ORDER BY revision`,
        )
        .all(...bind(key))
        .map((row) => decode(row.payload)),
    )
  }

  /**
   * The route an agent is configured to use: this project's, else the shared one. Synchronous,
   * so an agent transform can read it while the host builds the agent.
   */
  agentRoute(agentID: string): {
    route: NonNullable<ModelMappingRecord["route"]>
    scope: "project" | "shared"
    revision: number
  } | null {
    const layers = this.layers(agentID, undefined, "native-agent")
    for (const scope of ["project", "shared"] as const) {
      const record = layers[scope]
      if (record?.route) return { route: record.route, scope, revision: record.revision }
    }
    return null
  }

  /** Read all applicable layers in one SQLite transaction for a consistent resolution snapshot. */
  layers(
    persona: ModelMappingSubject,
    taskID?: string,
    subjectKind?: ModelMappingSubjectKind,
  ): ModelMappingLayers {
    const parsedPersona = ModelMappingSubject.parse(persona)
    const kind = mappingSubjectKind(parsedPersona, subjectKind)
    const read = (db: Database, target: ModelMappingTargetInput) =>
      currentIn(db, keyFor(target, this.repository.projectDirectory, parsedPersona, kind))
    return this.view((db) => ({
      task:
        taskID !== undefined && kind === "persona"
          ? read(db, { scope: "task", taskID: z.uuid().parse(taskID) })
          : null,
      project: read(db, { scope: "project" }),
      shared: read(db, { scope: "shared" }),
    }))
  }
}
