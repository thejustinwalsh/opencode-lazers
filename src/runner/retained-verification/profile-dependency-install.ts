import { lstatSync, readlinkSync, readdirSync } from "node:fs"
import type { Stats } from "node:fs"
import { join, relative } from "node:path"
import { fingerprint } from "../../identity.ts"
import { stageCandidateDependencies } from "./dependency-staging.ts"
import type { RetainedCheckProfile, RetainedDependencyInstaller } from "./isolation.ts"

/** Run proven profile installs while journaling any private node_modules tree they create. */
export async function installProfileDependencies(input: {
  profile: RetainedCheckProfile
  candidateWorkspace: string
  candidateDependencies: string
  candidateManifest: boolean
  ownedDependencies: string
  environment: Record<string, string>
  signal: AbortSignal
  dependencyInstaller?: RetainedDependencyInstaller
  defaultInstaller: RetainedDependencyInstaller
  observeDependencyInstall: () => Stats | undefined
  assertNotCancelled: () => void
  onDependencyInstallReserved?: (path: string) => void
  onDependencyInstallCreated?: (resource: {
    path: string
    realPath: string
    device: number
    inode: number
  }) => void
  onDependencyInstallRemoved?: (path: string) => void
}): Promise<void> {
  const install = input.dependencyInstaller ?? input.defaultInstaller
  let reserved = false
  try {
    for (const entry of input.profile.installs) {
      if (entry.source === "none") continue
      if (input.candidateManifest && !reserved) {
        input.onDependencyInstallReserved?.(input.candidateDependencies)
        reserved = true
      }
      await install({
        candidateWorkspace: input.candidateWorkspace,
        environment: input.environment,
        signal: input.signal,
        command: entry.source === "profile" ? ["/bin/sh", "-c", entry.command] : entry.argv,
      })
    }
  } catch (error) {
    if (reserved) input.observeDependencyInstall()
    throw error
  }
  if (!reserved) return

  const written = input.observeDependencyInstall()
  input.assertNotCancelled()
  if (written) {
    if (written.isSymbolicLink() || !written.isDirectory())
      throw new Error("Candidate dependency install left an unexpected node_modules entry")
    stageCandidateDependencies(input.candidateDependencies, input.ownedDependencies)
  }
  input.onDependencyInstallRemoved?.(input.candidateDependencies)
  input.assertNotCancelled()
}

/** Run only already-proven profile installs in an owned runner checkout. */
export async function runProvenProfileInstalls(input: {
  profile: RetainedCheckProfile
  candidateWorkspace: string
  environment: Record<string, string>
  signal: AbortSignal
  install: RetainedDependencyInstaller
}): Promise<void> {
  for (const entry of input.profile.installs) {
    if (entry.source === "none") continue
    await input.install({
      candidateWorkspace: input.candidateWorkspace,
      environment: input.environment,
      signal: input.signal,
      command: entry.source === "profile" ? ["/bin/sh", "-c", entry.command] : entry.argv,
    })
  }
}

/** A small witness that profile-created dependency outputs still exist in this exact checkout. */
export function profileDependencyOutputIdentity(workspace: string): string {
  const outputs = sourceDirectories(workspace).flatMap((directory) => {
    const dependencies = join(directory, "node_modules")
    try {
      return dependencyTreeIdentity(dependencies, workspace)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      return []
    }
  })
  return fingerprint(outputs.sort((left, right) => left.path.localeCompare(right.path)))
}

type DependencyEntryIdentity = {
  path: string
  device: number
  inode: number
  mode: number
  size: number
  modifiedAt: number
  target?: string
}

function sourceDirectories(workspace: string): string[] {
  const directories = [workspace]
  const result: string[] = []
  while (directories.length) {
    const directory = directories.pop()!
    result.push(directory)
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== ".git" && entry.name !== "node_modules")
        directories.push(join(directory, entry.name))
    }
  }
  return result
}

function dependencyTreeIdentity(root: string, workspace: string): DependencyEntryIdentity[] {
  const rootStat = lstatSync(root)
  const result = [dependencyEntry(root, rootStat, workspace)]
  if (!rootStat.isDirectory()) return result
  const directories = [root]
  while (directories.length) {
    const directory = directories.pop()!
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      const stat = lstatSync(path)
      result.push(dependencyEntry(path, stat, workspace))
      if (stat.isDirectory()) directories.push(path)
    }
  }
  return result
}

function dependencyEntry(path: string, stat: Stats, workspace: string): DependencyEntryIdentity {
  return {
    path: relative(workspace, path),
    device: stat.dev,
    inode: stat.ino,
    mode: stat.mode,
    size: stat.size,
    modifiedAt: stat.mtimeMs,
    ...(stat.isSymbolicLink() ? { target: readlinkSync(path) } : {}),
  }
}
