import { gitRun } from "../runner/integration/git.ts"

export function githubRepositoryFromRemote(url: string): string | undefined {
  if (url.includes("\n") || url.includes("\r")) return
  let host: string
  let path: string
  if (/^https?:\/\//i.test(url)) {
    const web = URL.parse(url)
    if (!web || web.search || web.hash) return
    host = web.host
    path = web.pathname
  } else if (/^ssh:\/\//i.test(url)) {
    const ssh = URL.parse(url)
    if (!ssh || ssh.search || ssh.hash) return
    host = ssh.hostname
    path = ssh.pathname
  } else {
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(url)
    if (!scp) return
    host = scp[1]!
    path = scp[2]!
  }
  const normalizedHost = host.toLowerCase()
  if (!/^[a-z0-9][a-z0-9._-]*(?::\d{1,5})?$/i.test(normalizedHost)) return
  const parts = path
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "")
    .split("/")
  if (parts.length !== 2 || parts.some((part) => !/^[\w.-]+$/.test(part))) return
  return `${normalizedHost}/${parts.join("/")}`.toLowerCase()
}

export async function readGithubRepository(directory: string, remote: string) {
  const fetch = await gitRun(directory, ["remote", "get-url", "--", remote])
  if (fetch.code !== 0) throw new Error("Cannot read the selected Git remote")
  const repository = githubRepositoryFromRemote(fetch.stdout)
  if (!repository) throw new Error("Choose a GitHub HTTPS or SSH remote")
  return repository
}
