type PullIdentity = { id: string; url: string; number: number | null }

export function sameObservedPullRequest(
  recorded: PullIdentity,
  observed: PullIdentity,
  repository: string,
): boolean {
  if (
    recorded.number !== observed.number ||
    recorded.url.toLowerCase() !== observed.url.toLowerCase()
  )
    return false
  const [, owner, name] = repository.toLowerCase().split("/")
  const locator = `github:${owner}/${name}#${observed.number}`
  return (
    recorded.id === observed.id ||
    (recorded.id.toLowerCase() === locator && observed.id.toLowerCase() !== locator)
  )
}

export function pullRequestAddress(pullRequest: {
  url: string
}): { repository: string; number: number } | undefined {
  const url = URL.parse(pullRequest.url)
  if (!url || url.protocol !== "https:" || url.username || url.password) return undefined
  if (url.search || url.hash) return undefined
  const match = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/.exec(url.pathname)
  if (!match) return undefined
  const number = Number(match[3])
  if (!Number.isSafeInteger(number) || number < 1) return undefined
  return {
    repository: `${url.host.toLowerCase()}/${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}`,
    number,
  }
}
