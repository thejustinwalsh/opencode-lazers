import { z } from "zod"
import { githubRepositoryFromRemote } from "../../projects/github-remote.ts"
import {
  observeStack,
  stackHostCommand,
  type StackHostCommand,
  type StackSnapshot,
} from "./host.ts"

export const StackHealInput = z.strictObject({
  directory: z.string().min(1),
  remote: z.string().min(1),
  repository: z.string().min(1),
  stackNumber: z.number().int().positive(),
  survivorPullRequest: z.number().int().positive(),
  expectedHead: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/),
})
export type StackHealInput = z.infer<typeof StackHealInput>

export type StackHealResult = {
  snapshot: StackSnapshot
  pullRequest: number
  base: string
}

function fail(message: string): never {
  throw new Error(message)
}

function repositoryPath(repository: string): { host: string; path: string } {
  const canonical =
    githubRepositoryFromRemote(repository) ?? githubRepositoryFromRemote(`https://${repository}`)
  if (!canonical) fail("The enrolled GitHub repository is invalid")
  const slash = canonical.indexOf("/")
  return { host: canonical.slice(0, slash), path: canonical.slice(slash + 1) }
}

async function defaultBranch(input: StackHealInput, command: StackHostCommand): Promise<string> {
  const { host, path } = repositoryPath(input.repository)
  const result = await command(input.directory, "gh", [
    "api",
    "--hostname",
    host,
    `repos/${path}`,
    "--jq",
    ".default_branch",
  ])
  if (result.code !== 0 || !result.stdout.trim())
    fail("Read the repository default branch before healing the stack")
  return result.stdout.trim()
}

/** Retarget one verified surviving PR after a merged parent was not moved by GitHub. */
export async function healStackSurvivor(
  input: StackHealInput,
  command: StackHostCommand = stackHostCommand,
): Promise<StackHealResult> {
  const before = await observeStack(
    {
      directory: input.directory,
      remote: input.remote,
      repository: input.repository,
      stackNumber: input.stackNumber,
    },
    command,
  )
  if (before.status !== "observed") fail(before.reason)
  const defaultRef = await defaultBranch(input, command)
  if (before.snapshot.trunk !== defaultRef)
    fail(
      `The stack trunk ${before.snapshot.trunk} is not the repository default branch ${defaultRef}`,
    )
  const survivorIndex = before.snapshot.members.findIndex(
    (member) => member.number === input.survivorPullRequest,
  )
  if (survivorIndex <= 0)
    fail("The selected pull request is not a surviving child of a merged stack member")
  const survivor = before.snapshot.members[survivorIndex]!
  if (survivor.state !== "OPEN") fail("The selected survivor is not open")
  if (survivor.head !== input.expectedHead)
    fail("The surviving pull request head changed; inspect the task before healing it")
  if (!before.snapshot.members.slice(0, survivorIndex).every((member) => member.state === "MERGED"))
    fail("Only a confirmed merged prefix can be healed")
  if (survivor.base === before.snapshot.trunk)
    return { snapshot: before.snapshot, pullRequest: survivor.number, base: survivor.base }
  const mergedParent = before.snapshot.members[survivorIndex - 1]!
  if (survivor.base !== mergedParent.branch)
    fail("The surviving pull request has a different base; inspect it before healing the stack")
  const edit = await command(input.directory, "gh", [
    "pr",
    "edit",
    String(input.survivorPullRequest),
    "--repo",
    input.repository,
    "--base",
    before.snapshot.trunk,
  ])
  if (edit.code !== 0)
    fail(edit.stderr || "GitHub rejected the base update; inspect the bound task and PR")
  const after = await observeStack(
    {
      directory: input.directory,
      remote: input.remote,
      repository: input.repository,
      stackNumber: input.stackNumber,
    },
    command,
  )
  if (after.status !== "observed")
    fail(`Base update was sent but could not be confirmed: ${after.reason}`)
  const updated = after.snapshot.members.find(
    (member) => member.number === input.survivorPullRequest,
  )
  if (!updated || updated.base !== after.snapshot.trunk || updated.head !== input.expectedHead)
    fail("Base update was not confirmed without a head change; leave the task held for review")
  return { snapshot: after.snapshot, pullRequest: updated.number, base: updated.base }
}
