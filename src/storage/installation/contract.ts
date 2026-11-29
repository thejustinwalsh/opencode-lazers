import type { Database } from "bun:sqlite"
import { schemaModules } from "../../database-schema.ts"
import type { TaskRepository } from "../../storage.ts"

/** A module whose installer is limited to schema/data changes inside the startup transaction. */
export type SchemaInstallationExtension = {
  readonly name: string
  readonly generation: number
  readonly tables: readonly string[]
  readonly install: (db: Database) => void
  /** Hooks, projections, workers, and other runtime activation happen only after commit. */
  readonly activate?: (repository: TaskRepository) => void
}

/** A schema participant with its own existing installer; it must not activate runtime work. */
export type InstallationParticipant = {
  readonly name: string
  readonly install: (repository: TaskRepository) => void
}

export type InstallationStep = SchemaInstallationExtension | InstallationParticipant

function isSchemaExtension(step: InstallationStep): step is SchemaInstallationExtension {
  return "generation" in step
}

/** Run required installers atomically, then publish the extensions' activations after commit. */
export function installExtensions(
  repository: TaskRepository,
  steps: readonly InstallationStep[],
): void {
  const supported = new Map<string, number>(
    Object.entries(schemaModules).map(([name, module]) => [name, module.generation]),
  )
  for (const step of steps) if (isSchemaExtension(step)) supported.set(step.name, step.generation)
  const installed = repository.read((db) =>
    db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_modules'").get()
      ? db
          .query<{ module: string; generation: number }, []>(
            "SELECT module,generation FROM schema_modules",
          )
          .all()
      : [],
  )
  for (const module of installed) {
    const generation = supported.get(module.module)
    if (generation !== undefined && module.generation > generation)
      throw new Error(
        `Unsupported LAZERS schema module ${module.module} generation ${module.generation}`,
      )
  }

  repository.installationTransaction(() => {
    for (const step of steps) {
      if (isSchemaExtension(step)) {
        repository.installSchema(step.name, step.generation, step.tables, step.install)
        const activate = step.activate
        if (activate) repository.afterCommit(() => activate(repository))
      } else {
        step.install(repository)
      }
    }
  })
}
