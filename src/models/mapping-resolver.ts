import { modelSubjectLabel } from "./agent-ids.ts"
import {
  ModelMappingResolutionInputSchema,
  ModelMappingResolutionSchema,
} from "./mapping-schema.ts"
import type { ModelMappingRecord, ModelMappingResolution } from "./mapping-schema.ts"
import { ModelMappingStore } from "./mapping-store.ts"

function hasRoute(mapping: ModelMappingRecord | null): mapping is ModelMappingRecord & {
  route: NonNullable<ModelMappingRecord["route"]>
} {
  return mapping !== null && mapping.route !== null
}

/** Resolves task > project > shared without catalog lookup or route substitution. */
export class ModelMappingResolver {
  constructor(readonly mappings: ModelMappingStore) {}

  resolve(input: unknown): ModelMappingResolution {
    const request = ModelMappingResolutionInputSchema.parse(input)
    const layers = this.mappings.layers(request.persona, request.taskID, request.subjectKind)
    const winner = [layers.task, layers.project, layers.shared].find(hasRoute)
    const subject = {
      persona: request.persona,
      ...(request.subjectKind ? { subjectKind: request.subjectKind } : {}),
      personaLabel: modelSubjectLabel(request.persona, request.subjectKind),
    }

    if (!winner)
      return ModelMappingResolutionSchema.parse({
        schemaVersion: 1,
        status: "unassigned",
        ...subject,
        route: null,
        provenance: null,
      })

    return ModelMappingResolutionSchema.parse({
      schemaVersion: 1,
      status: "assigned",
      ...subject,
      route: winner.route,
      provenance: { target: winner.target, revision: winner.revision },
    })
  }
}
