import { normalizeRemote } from "../project-key.ts"
import { gitRun } from "../runner/integration/git.ts"

export function githubRepositoryFromRemote(url: string): string | undefined {
  if (url.includes("\n") || url.includes("\r")) return
  if (/^https?:\/\//i.test(url)) {
    const web = URL.parse(url)
    if (!web || web.port || web.search || web.hash) return
  } else if (!/^ssh:\/\//i.test(url) && !/^(?:[^@/\s]+@)?[\w.-]+:[\w.-]/.test(url)) return
  const repo = normalizeRemote(url).toLowerCase()
  return /^[a-z0-9][a-z0-9.-]*\/[\w.-]+\/[\w.-]+$/.test(repo) ? repo : undefined
}

export async function readGithubRepository(directory: string, remote: string) {
  const fetch = await gitRun(directory, ["remote", "get-url", "--", remote])
  if (fetch.code !== 0) throw new Error("Cannot read the selected Git remote")
  const repository = githubRepositoryFromRemote(fetch.stdout)
  if (!repository) throw new Error("Choose a GitHub HTTPS or SSH remote")
  return repository
}
