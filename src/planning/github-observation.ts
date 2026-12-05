import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { z } from "zod"
import { normalizeRemote } from "../project-key.ts"
import { gitRun } from "../runner/integration/git.ts"

export const GithubWatch = z.strictObject({
  remote: z.string().regex(/^[\w][\w./-]*$/),
  base: z.string().trim().min(1).optional(),
  reviewedHead: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
  pr: z.number().int().positive().optional(),
})

const repository = z.object({
  url: z.url(),
  defaultBranchRef: z.object({ name: z.string() }).nullable(),
  mergeCommitAllowed: z.boolean(),
  rebaseMergeAllowed: z.boolean(),
  squashMergeAllowed: z.boolean(),
})
const mergedPR = z.object({
  number: z.number(),
  url: z.url(),
  baseRefName: z.string(),
  mergedAt: z.iso.datetime(),
  mergeCommit: z.object({ oid: z.string() }).nullable(),
})
const observedPR = mergedPR.extend({
  mergedAt: z.iso.datetime().nullable(),
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  headRefOid: z.string(),
  headRefName: z.string(),
  isDraft: z.boolean(),
  mergeStateStatus: z.string(),
  reviewDecision: z.string().nullable(),
})

const exec = promisify(execFile)
async function gh(directory: string, args: string[]) {
  const result = await exec("gh", args, {
    cwd: directory,
    timeout: 15_000,
    maxBuffer: 256 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: "1" },
  })
  return JSON.parse(result.stdout) as unknown
}

export async function observeGithub(
  directory: string,
  watch: z.infer<typeof GithubWatch>,
  read = gh,
) {
  let stage = "remote"
  try {
    const remote = await gitRun(directory, ["remote", "get-url", "--", watch.remote])
    if (remote.code !== 0) throw new Error("Cannot read the selected Git remote")
    if (!/^(?:https?:\/\/|ssh:\/\/|(?:[^@/\s]+@)?[\w.-]+:)/i.test(remote.stdout))
      throw new Error("Choose a GitHub HTTPS or SSH remote")
    const repo = normalizeRemote(remote.stdout)
    if (!/^[\w.-]+\/[\w.-]+\/[\w.-]+$/.test(repo))
      throw new Error("Expected a GitHub repository URL")
    stage = "repository"
    const facts = repository.parse(
      await read(directory, [
        "repo",
        "view",
        repo,
        "--json",
        Object.keys(repository.shape).join(","),
      ]),
    )
    const base = watch.base ?? facts.defaultBranchRef?.name
    if (!base) throw new Error("Choose a target branch for this repository")
    const context = { repository: facts, remote: watch.remote, base }
    if (!watch.pr) {
      stage = "merge history"
      const examples = z
        .array(mergedPR)
        .parse(
          await read(directory, [
            "pr",
            "list",
            "--repo",
            repo,
            "--state",
            "merged",
            "--base",
            base,
            "--limit",
            "3",
            "--json",
            Object.keys(mergedPR.shape).join(","),
          ]),
        )
      return { status: "observed", ...context, examples }
    }
    stage = "pull request"
    const pr = observedPR.parse(
      await read(directory, [
        "pr",
        "view",
        String(watch.pr),
        "--repo",
        repo,
        "--json",
        Object.keys(observedPR.shape).join(","),
      ]),
    )
    if (pr.number !== watch.pr || pr.url !== facts.url + "/pull/" + watch.pr)
      throw new Error("GitHub returned a different pull request")
    let landing: "reconcile" | "open" | "closed-unmerged" | "merged" | "unconfirmed"
    if (pr.baseRefName !== base || (watch.reviewedHead && pr.headRefOid !== watch.reviewedHead))
      landing = "reconcile"
    else if (pr.state === "MERGED" && pr.mergedAt) landing = "merged"
    else if (pr.state === "CLOSED" && !pr.mergedAt) landing = "closed-unmerged"
    else if (pr.state === "OPEN" && !pr.mergedAt) landing = "open"
    else landing = "unconfirmed"
    return { status: "observed", ...context, pr, landing }
  } catch (error) {
    return {
      status: "unavailable",
      remote: watch.remote,
      stage,
      reason: error instanceof Error ? error.message.slice(0, 600) : String(error),
    }
  }
}
