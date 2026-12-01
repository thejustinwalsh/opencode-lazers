import { realpath } from "node:fs/promises"
import type { TaskSpec } from "../../task.ts"
import type { TaskStartSource, TaskStartSourceRequired } from "../../tasks/contract.ts"
import { captureCheckoutWorkspace } from "./binding.ts"

/** Old task provenance has no branch identity. Only an unchanged source HEAD is unambiguous. */
export async function recordedTaskSource(task: TaskSpec, canonicalDirectory: string) {
  if (task.provenance.startingRevision.kind !== "git") return undefined
  try {
    const captured = await captureCheckoutWorkspace(
      task.provenance.workspaceDirectory,
      canonicalDirectory,
      { origin: "operator" },
    )
    if (
      (await realpath(task.provenance.workspaceDirectory)) !== captured.binding.directory ||
      captured.observation.head !== task.provenance.startingRevision.commit
    )
      return undefined
    return captured
  } catch {
    return undefined
  }
}

export async function taskSourceChoices(
  canonicalDirectory: string,
  reason: string,
): Promise<TaskStartSourceRequired> {
  try {
    const { observation } = await captureCheckoutWorkspace(canonicalDirectory, canonicalDirectory, {
      origin: "operator",
    })
    return {
      status: "source_required",
      reason,
      choices: (["root", "branch"] as const).map((kind) => ({ kind, ...observation })),
    }
  } catch {
    return {
      status: "source_required",
      reason: `${reason} The project root is unavailable; restore it before choosing a source.`,
      choices: [],
    }
  }
}

/** The exact displayed checkout/branch/revision must still match at the write boundary. */
export async function selectedTaskSource(source: TaskStartSource, canonicalDirectory: string) {
  const captured = await captureCheckoutWorkspace(canonicalDirectory, canonicalDirectory, {
    origin: "operator",
  })
  const observed = captured.observation
  if (
    source.directory !== observed.directory ||
    source.branch !== observed.branch ||
    source.head !== observed.head
  )
    throw new Error("The selected source changed. Refresh and choose again.")
  return captured
}
