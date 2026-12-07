import { gitRun, isObjectID } from "./git.ts"

function sourceRef(integrationID: string, kind: "base" | "artifact"): string {
  return `refs/lazers/integration-sources/${integrationID}/${kind}`
}

export async function retainCommit(directory: string, ref: string, commit: string): Promise<void> {
  if (!isObjectID(commit)) throw new Error("Integration source retention requires full commit IDs")
  const resolved = await gitRun(directory, ["rev-parse", "--verify", `${commit}^{commit}`])
  if (resolved.code !== 0 || resolved.stdout !== commit)
    throw new Error(`Integration source commit is unavailable: ${commit}`)

  const retained = await gitRun(directory, ["update-ref", ref, commit, ""])
  if (retained.code === 0) return
  const existing = await gitRun(directory, ["rev-parse", "--verify", `${ref}^{commit}`])
  if (existing.code !== 0 || existing.stdout !== commit)
    throw new Error(`Could not retain integration source ${commit}: ${retained.stderr}`)
}

async function retainVerificationHead(directory: string, handoffID: string, head: string) {
  const ref = `refs/lazers/verification/${Buffer.from(handoffID).toString("hex")}/${head}`
  await retainCommit(directory, ref, head)
  return { head, ref }
}

/** Content containment does not keep the exact checked or live commit reachable. */
export async function retainVerificationHeads(
  directory: string,
  handoffID: string,
  {
    head,
    checkedCommit,
    finalHead,
  }: { head: string; checkedCommit?: string | null; finalHead?: string },
) {
  if (checkedCommit != null && checkedCommit !== head && checkedCommit !== finalHead)
    await retainVerificationHead(directory, handoffID, checkedCommit)
  // The removal receipt describes the live checkout, not the separate checked object.
  if (head !== finalHead) return retainVerificationHead(directory, handoffID, head)
}

/** Keep the original attempt comparison's Git objects reachable through cleanup and GC. */
export async function retainIntegrationSource(
  directory: string,
  integrationID: string,
  base: string,
  artifact: string,
): Promise<void> {
  if (!/^[0-9a-f-]{36}$/.test(integrationID))
    throw new Error("Integration source retention requires a generated integration ID")
  await Promise.all([
    retainCommit(directory, sourceRef(integrationID, "base"), base),
    retainCommit(directory, sourceRef(integrationID, "artifact"), artifact),
  ])
}

/**
 * Keep an Auditor review worktree's unlanded head reachable after the worktree is removed. The ref
 * only preserves the commits for the Architect; it does not accept or land them.
 */
export async function retainIntegrationReviewHead(
  directory: string,
  reviewID: string,
  head: string,
): Promise<string> {
  if (!/^[0-9a-f-]{36}$/.test(reviewID))
    throw new Error("Review head retention requires a generated review ID")
  const ref = `refs/lazers/integration-reviews/${reviewID}/${head}`
  await retainCommit(directory, ref, head)
  return ref
}
