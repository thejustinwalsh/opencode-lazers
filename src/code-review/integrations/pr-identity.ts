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
