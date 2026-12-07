import { projectKeyFor } from "../project-key.ts"
import { worktreeCopyOnWriteOption } from "../projects/setting-schemas.ts"
import { projectKeyOfDirectory, projectSettings } from "../projects/settings.ts"
import { dirname, resolve } from "node:path"
import { sameCanonicalProjectDirectory } from "./cleanup/canonical-ownership.ts"
import type { TaskRepository } from "../storage.ts"
import { seedNativeWorktreeCaches } from "./worktree-caches.ts"
import { checkoutWritersAbsent } from "./worktree-checkout-writers.ts"

type NativeProjectRevision = {
  projectID: string
  canonical: string
  updated: number
  startCommand: string | null
}

type ReadProjectRevision = () => Promise<NativeProjectRevision | undefined>

export type NativeNoStartCachePlan<Client> = {
  client: Client
  revision: NativeProjectRevision
}

const REVISION_CLOCK_WAIT_MS = 25

type NativeProjectRow = {
  id?: unknown
  canonical?: unknown
  commands?: unknown
  time?: { updated?: unknown; archived?: unknown }
}

export async function observeNativeProjectRevision(input: {
  projectID: string
  projectDirectory: string
  readProjects(): Promise<unknown>
  assertNativeProcess(): Promise<void>
}): Promise<NativeProjectRevision | undefined> {
  try {
    await input.assertNativeProcess()
    const projects = await input.readProjects()
    await input.assertNativeProcess()
    if (!Array.isArray(projects)) return
    const matches = (projects as NativeProjectRow[]).filter(
      (project) => project.id === input.projectID,
    )
    if (matches.length !== 1) return
    const [project] = matches
    if (
      !project ||
      typeof project.canonical !== "string" ||
      !sameCanonicalProjectDirectory(input.projectDirectory, project.canonical) ||
      !project.time ||
      !Number.isSafeInteger(project.time.updated) ||
      project.time.archived !== undefined
    )
      return
    const commands = project.commands
    if (commands !== undefined && (typeof commands !== "object" || commands === null)) return
    const start =
      commands && "start" in commands ? (commands as { start?: unknown }).start : undefined
    if (start !== undefined && typeof start !== "string") return
    return {
      projectID: input.projectID,
      canonical: project.canonical,
      updated: project.time.updated as number,
      startCommand: start ?? null,
    }
  } catch {
    return
  }
}

async function nativeWorktreeCacheOption(
  repository: Pick<TaskRepository, "projectDirectory" | "read">,
  pluginOption: unknown,
) {
  const configured = worktreeCopyOnWriteOption(pluginOption)
  const projectKey =
    projectKeyOfDirectory(repository, repository.projectDirectory) ??
    (await projectKeyFor(repository.projectDirectory)).key
  const enabled = projectSettings(repository, projectKey, {
    worktreeCopyOnWrite: configured?.enabled ?? false,
  }).worktreeCopyOnWrite
  if (!enabled) return
  return configured?.enabled ? pluginOption : true
}

function noStartConfigured(revision: NativeProjectRevision | undefined) {
  return revision !== undefined && !(revision.startCommand ?? "").trim()
}

function sameRevision(left: NativeProjectRevision, right: NativeProjectRevision | undefined) {
  return Boolean(
    right &&
    left.projectID === right.projectID &&
    left.canonical === right.canonical &&
    left.updated === right.updated &&
    left.startCommand === right.startCommand,
  )
}

async function waitPastRevision(revision: number, now: () => number) {
  const deadline = performance.now() + REVISION_CLOCK_WAIT_MS
  while (now() <= revision && performance.now() < deadline)
    await new Promise<void>((resolve) => setTimeout(resolve, 1))
  return now() > revision
}

/**
 * OpenCode 2.4.4 exposes `time.updated` as a millisecond Date.now() stamp, not a counter.
 * Make the sampled revision stale before native create so an update during command capture
 * cannot hide behind the same millisecond. Clock uncertainty and moving project data skip cache
 * seeding; a backward-then-forward system-clock adjustment remains outside this API's proof.
 */
export async function prepareNativeNoStartRevision(
  read: ReadProjectRevision,
  now: () => number = Date.now,
) {
  const initial = await read()
  if (!initial || !noStartConfigured(initial)) return
  if (!(await waitPastRevision(initial.updated, now))) return
  const current = await read()
  if (
    !current ||
    !noStartConfigured(current) ||
    !sameRevision(initial, current) ||
    now() <= current.updated
  )
    return
  return current
}

export async function nativeNoStartRevisionUnchanged(
  before: NativeProjectRevision,
  read: ReadProjectRevision,
  now: () => number = Date.now,
) {
  if (now() <= before.updated) return false
  const after = await read()
  return Boolean(
    after && noStartConfigured(after) && sameRevision(before, after) && now() > after.updated,
  )
}

export async function prepareNativeNoStartCachePlan<Client>(input: {
  sourceDirectory: string
  directory: string
  branch?: string
  repository: Pick<TaskRepository, "projectDirectory" | "read">
  pluginOption: unknown
  getClient(): Promise<Client>
  readRevision(client: Client): Promise<NativeProjectRevision | undefined>
}): Promise<NativeNoStartCachePlan<Client> | undefined> {
  if (
    resolve(input.sourceDirectory) !== resolve(input.repository.projectDirectory) ||
    resolve(input.directory) !== resolve(`${input.repository.projectDirectory}.worktrees`) ||
    (process.platform !== "darwin" && process.platform !== "linux")
  )
    return
  try {
    const option = await nativeWorktreeCacheOption(input.repository, input.pluginOption)
    if (option === undefined || !(await checkoutWritersAbsent(input.sourceDirectory, input.branch)))
      return
    const client = await input.getClient()
    const revision = await prepareNativeNoStartRevision(() => input.readRevision(client))
    if (revision) return { client, revision }
  } catch {
    // Eligibility is optional; native worktree creation retains its failure semantics.
  }
}

export async function seedNativeTaskWorktreeCache<Client>(input: {
  plan: NativeNoStartCachePlan<Client> | undefined
  directory: string
  repository: Pick<TaskRepository, "projectDirectory" | "read">
  pluginOption: unknown
  registeredGitWorktree(client: Client, directory: string): Promise<boolean>
  readRevision(client: Client): Promise<NativeProjectRevision | undefined>
}) {
  const plan = input.plan
  if (
    !plan ||
    resolve(dirname(input.directory)) !== resolve(`${input.repository.projectDirectory}.worktrees`)
  )
    return
  try {
    if (!(await input.registeredGitWorktree(plan.client, input.directory))) return
    if (
      !(await nativeNoStartRevisionUnchanged(plan.revision, () => input.readRevision(plan.client)))
    )
      return
    const option = await nativeWorktreeCacheOption(input.repository, input.pluginOption)
    if (option !== undefined)
      await seedNativeWorktreeCaches(input.repository.projectDirectory, input.directory, option)
  } catch {
    // Optional cache seeding never changes native worktree success.
  }
}
