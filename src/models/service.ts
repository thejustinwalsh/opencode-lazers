import { ModelMappingResolver } from "./mapping-resolver.ts"
import { ModelMappingStore } from "./mapping-store.ts"
import type { ModelMappingUpdate } from "./mapping-schema.ts"
import { ModelMappingToolInput, ModelMappingUpdateSchema } from "./mapping-schema.ts"
import { ModelSettingsInputSchema, ModelSettingsOutputSchema } from "./contract.ts"
import type { ModelSettingsInput, ModelSettingsOutput } from "./contract.ts"
import type { TaskRepository } from "../storage.ts"

import {
  isAgentSubject,
  LAZERS_AGENTS,
  MODEL_ASSIGNMENT_SUBJECTS,
  modelSubjectLabel,
} from "./agent-ids.ts"
import type { ModelMappingSubjectKind } from "./agent-ids.ts"

/** One project-scoped facade over the existing durable mapping store and resolver. */
export class ModelSettingsService {
  readonly mappings: ModelMappingStore
  readonly resolver: ModelMappingResolver

  constructor(readonly repository: TaskRepository) {
    this.mappings = new ModelMappingStore(repository)
    this.resolver = new ModelMappingResolver(this.mappings)
  }

  private ensureTask(taskID: string): void {
    if (this.repository.resolveTaskID(taskID) !== taskID)
      throw new Error("Task is unavailable in this project")
  }

  settings(input: unknown = {}): ModelSettingsOutput {
    const request: ModelSettingsInput = ModelSettingsInputSchema.parse(input)
    if (request.taskID !== undefined) this.ensureTask(request.taskID)
    const settingsSubjects = MODEL_ASSIGNMENT_SUBJECTS.map(
      (
        persona,
      ): {
        persona: string
        subjectKind?: ModelMappingSubjectKind
      } => ({ persona }),
    )
    if (request.agentID && !LAZERS_AGENTS.some(({ agentID }) => agentID === request.agentID))
      settingsSubjects.push({ persona: request.agentID, subjectKind: "native-agent" })

    return this.repository.atomic(() =>
      ModelSettingsOutputSchema.parse({
        projectDirectory: this.repository.projectDirectory,
        taskID: request.taskID ?? null,
        // Personas and built-in agents stay stable; an optional exact ID adds one custom subject.
        personas: settingsSubjects.map((subject) => ({
          ...subject,
          personaLabel: modelSubjectLabel(subject.persona, subject.subjectKind),
          layers: this.mappings.layers(subject.persona, request.taskID, subject.subjectKind),
          resolution: this.resolver.resolve({
            ...subject,
            ...(request.taskID ? { taskID: request.taskID } : {}),
          }),
        })),
      }),
    )
  }

  configure(input: unknown) {
    const update: ModelMappingUpdate = ModelMappingUpdateSchema.parse(input)
    this.assertTarget(update)
    return this.mappings.update(update)
  }

  /** Model tool: no revision supplied; writes against the current mapping. */
  configureCurrent(input: unknown) {
    const update = ModelMappingToolInput.parse(input)
    this.assertTarget(update)
    return this.mappings.overwrite(update)
  }

  private assertTarget(update: Pick<ModelMappingUpdate, "target" | "persona" | "subjectKind">) {
    if (update.target.scope === "task") {
      // An agent is the same agent in every task; only personas can be overridden per task.
      if (isAgentSubject(update.persona, update.subjectKind))
        throw new Error("An agent route is not task-scoped")
      this.ensureTask(update.target.taskID)
    }
  }
}
