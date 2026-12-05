import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { githubRepositoryFromRemote } from "./github-remote.ts"

type CommandResult = { code: number; stdout: string; stderr: string; timedOut?: boolean }
type CommandRunner = (directory: string, command: string, args: string[]) => Promise<CommandResult>

const exec = promisify(execFile)

async function command(
  directory: string,
  executable: string,
  args: string[],
): Promise<CommandResult> {
  try {
    const result = await exec(executable, args, {
      cwd: directory,
      timeout: 15_000,
      maxBuffer: 256 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" },
    })
    return { code: 0, stdout: result.stdout.trim(), stderr: result.stderr.trim() }
  } catch (error) {
    const failure = error as {
      code?: number | string
      stdout?: string
      stderr?: string
      message?: string
      killed?: boolean
      signal?: string
    }
    const timedOut =
      failure.code === "ETIMEDOUT" || failure.killed === true || failure.signal === "SIGTERM"
    return {
      code: timedOut ? 124 : typeof failure.code === "number" ? failure.code : 127,
      stdout: failure.stdout?.trim() ?? "",
      stderr: failure.stderr?.trim() || failure.message?.trim() || "command failed",
      timedOut,
    }
  }
}

type Capability = {
  status: "ready" | "missing" | "timeout" | "unauthorized" | "read-only" | "unavailable"
  detail: string
  checked: boolean
}

export type HostCapabilities = {
  remote: string | null
  remotePush: string | null
  repository: string | null
  git: Capability
  gh: Capability
  authentication: Capability
  repositoryRead: Capability
  repositoryWrite: Capability
  stack: Capability
  localOnly: boolean
  retryable: boolean
}

const capability = (status: Capability["status"], detail: string, checked = true): Capability => ({
  status,
  detail,
  checked,
})

function executable(name: string, result: CommandResult): Capability {
  if (result.code === 0)
    return capability("ready", result.stdout.split("\n")[0] || `${name} is available`)
  if (result.timedOut) return capability("timeout", `${name} timed out`)
  return capability("missing", `${name} is unavailable`)
}

export async function inspectHostCapabilities(
  directory: string,
  options: { remote?: string } | CommandRunner = {},
  run: CommandRunner = command,
): Promise<HostCapabilities> {
  if (typeof options === "function") {
    run = options
    options = {}
  }
  const [gitVersion, ghVersion] = await Promise.all([
    run(directory, "git", ["--version"]),
    run(directory, "gh", ["--version"]),
  ])
  const git = executable("git", gitVersion)
  const gh = executable("gh", ghVersion)
  const remotes = git.status === "ready" ? await run(directory, "git", ["remote"]) : undefined
  const names = remotes?.code === 0 ? remotes.stdout.split(/\r?\n/).filter(Boolean) : []
  const preferred =
    options.remote ??
    ["github", "origin"].find((name) => names.includes(name)) ??
    (names.length === 1 ? names[0] : undefined)
  const remote = preferred && names.includes(preferred) ? preferred : null
  const [fetchURL, pushURL, stackVersion] = await Promise.all([
    remote ? run(directory, "git", ["remote", "get-url", "--", remote]) : undefined,
    remote
      ? run(directory, "git", ["remote", "get-url", "--push", "--all", "--", remote])
      : undefined,
    gh.status === "ready" ? run(directory, "gh", ["stack", "--version"]) : undefined,
  ])
  const repository =
    fetchURL?.code === 0 ? (githubRepositoryFromRemote(fetchURL.stdout) ?? null) : null
  const remotePush =
    pushURL?.code === 0 ? (githubRepositoryFromRemote(pushURL.stdout) ?? null) : null
  const unavailable = capability(
    "unavailable",
    gh.status !== "ready"
      ? gh.detail
      : remote
        ? "Choose a remote with a GitHub repository URL"
        : options.remote
          ? `Git remote ${options.remote} is not configured`
          : "Select a GitHub repository remote",
    false,
  )
  const report: HostCapabilities = {
    remote,
    repository,
    remotePush,
    git,
    gh,
    stack: stackVersion ? executable("gh stack", stackVersion) : unavailable,
    authentication: unavailable,
    repositoryRead: unavailable,
    repositoryWrite: unavailable,
    localOnly: true,
    retryable: true,
  }
  if (!repository || gh.status !== "ready") return report
  const auth = await run(directory, "gh", [
    "auth",
    "status",
    "--hostname",
    repository.split("/")[0]!,
  ])
  if (auth.code !== 0) {
    report.authentication = capability(
      auth.timedOut ? "timeout" : "unauthorized",
      auth.timedOut ? "gh authentication check timed out" : "gh authentication is unavailable",
    )
    report.repositoryRead = report.repositoryWrite = capability(
      "unavailable",
      "Authenticate gh on the selected host first",
      false,
    )
    return report
  }
  report.authentication = capability("ready", "gh is authenticated")
  const repo = await run(directory, "gh", [
    "repo",
    "view",
    repository,
    "--json",
    "url,viewerPermission",
  ])
  let metadata: { url?: unknown; viewerPermission?: unknown } | undefined
  if (repo.code === 0) {
    try {
      metadata = JSON.parse(repo.stdout)
    } catch {
      metadata = undefined
    }
  }
  if (
    typeof metadata?.url !== "string" ||
    githubRepositoryFromRemote(metadata.url) !== repository
  ) {
    report.repositoryRead = capability(
      repo.timedOut ? "timeout" : "unavailable",
      "Could not verify the selected GitHub repository",
    )
    report.repositoryWrite = capability("unavailable", "Verify repository read access first", false)
    return report
  }
  report.repositoryRead = capability("ready", "Repository metadata is readable")
  if (remotePush !== repository) {
    report.repositoryWrite = capability(
      "unavailable",
      "Choose a single push URL for the selected GitHub repository",
    )
    return report
  }
  const permission = metadata.viewerPermission
  if (permission === "ADMIN" || permission === "MAINTAIN" || permission === "WRITE") {
    report.repositoryWrite = capability("ready", `GitHub permission ${permission}`)
    report.localOnly = false
    report.retryable = false
  } else if (permission === "READ" || permission === "TRIAGE" || permission === "NONE") {
    report.repositoryWrite = capability("read-only", `GitHub permission ${permission}`)
  } else {
    report.repositoryWrite = capability(
      "unavailable",
      "GitHub did not report a recognized write permission",
    )
  }
  return report
}
