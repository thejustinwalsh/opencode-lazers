import type { TaskRepository } from "../storage.ts"
import { loadedProjectProviderDirectories } from "../core/registry.ts"
import { createHash } from "node:crypto"
import { canonicalPath } from "./scope.ts"
import { projects } from "./registry.ts"
import type { OperatorScope, OperatorTarget } from "./operator-contract.ts"
export {
  type OperatorProject,
  type OperatorScope,
  type OperatorTarget,
} from "./operator-contract.ts"

/**
 * Resolve only records in this repository's registered project set. No project directory is
 * opened or booted; loaded is the live core registry's observation, and source freshness remains
 * owned by each producer.
 */
export function resolveOperatorScope(
  repository: Pick<TaskRepository, "path" | "read">,
  target: OperatorTarget = { kind: "all" },
  loaded: () => Iterable<string> = () => loadedProjectProviderDirectories(repository.path),
): OperatorScope {
  const registered = projects(repository)
  // A checkout can be re-registered under a new key. Its earlier registry row
  // retains history but has no paths to offer as a Dashboard scope.
  const selected =
    target.kind === "all"
      ? registered.filter((project) => project.paths.length > 0)
      : registered.filter((project) => project.key === target.key)

  if (target.kind === "project" && selected.length === 0)
    throw new Error("That operator project is not registered in this datastore.")

  const live = new Set([...loaded()].map(canonicalPath))
  const selectedPath = target.kind === "project" ? target.directory : undefined
  const scoped = selected.map((project) => {
    const selectedDirectory =
      selectedPath === undefined
        ? undefined
        : project.paths.find((path) => canonicalPath(path) === canonicalPath(selectedPath))
    if (selectedPath !== undefined && selectedDirectory === undefined)
      throw new Error("That operator checkout is not registered to the selected project.")
    const paths =
      selectedPath !== undefined && selectedDirectory ? [selectedDirectory] : project.paths
    const checkouts = paths.map((directory) => {
      const canonicalDirectory = canonicalPath(directory)
      return {
        directory,
        canonicalDirectory,
        loaded: live.has(canonicalDirectory),
      }
    })
    return {
      key: project.key,
      code: project.code,
      name: project.name,
      loaded: checkouts.some((checkout) => checkout.loaded),
      checkouts,
    }
  })
  const id = createHash("sha256").update(repository.path).digest("hex").slice(0, 20)
  return {
    target,
    coverage: {
      datastore: { id, kind: "lazers-plugin-database" },
      sources: {
        tasks: "stored-projection",
        radar: "stored-projection",
        models: "stored-projection",
      },
      projects: scoped,
      gaps: [
        { kind: "other-datastores", status: "not-enumerated" },
        { kind: "native-location", status: "unavailable-when-unloaded" },
        { kind: "producer-freshness", status: "source-reported" },
      ],
    },
    directories: scoped.flatMap((project) =>
      project.checkouts.map((checkout) => checkout.directory),
    ),
  }
}

export function sameOperatorScope(left: OperatorScope, right: OperatorScope): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}
