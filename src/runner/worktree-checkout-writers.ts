import { lstat, realpath } from "node:fs/promises"
import { isAbsolute, resolve } from "node:path"
import { gitAsync as git } from "./artifacts.ts"

async function hookAbsent(source: string, name: string) {
  const path = await git(source, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    `hooks/${name}`,
  ])
  return lstat(path).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === "ENOENT",
  )
}

async function filterMayRun(source: string, ref: string, config: Map<string, string>) {
  const drivers = new Set<string>()
  for (const key of config.keys()) {
    const driver = /^filter\.(.+)\.(?:clean|smudge|process)$/.exec(key)?.[1]
    if (driver) drivers.add(driver)
  }
  if (!drivers.size) return false

  // Read attributes from the requested tree, not the current source checkout. Defining a
  // driver (e.g. global Git LFS) does not by itself execute it.
  const attributesFile = config.get("core.attributesfile")
  if (attributesFile && !isAbsolute(attributesFile) && !attributesFile.startsWith("~/")) return true
  const commit = await git(source, ["rev-parse", "--verify", "--end-of-options", `${ref}^{tree}`])
  const paths = await git(source, ["ls-tree", "-r", "--name-only", "-z", commit])
  if (!paths) return false
  const attributes = await git(
    source,
    ["check-attr", `--source=${commit}`, "--stdin", "-z", "filter"],
    paths,
  )
  return attributes.split("\0").some((value, index) => index % 3 === 2 && drivers.has(value))
}

function literalGitdirPrefix(key: string) {
  const pattern = /^includeif\.gitdir:(.+)\.path$/.exec(key)?.[1]
  if (!pattern) return
  const home = process.env.HOME
  const expanded =
    pattern.startsWith("~/") && home && isAbsolute(home) ? `${home}${pattern.slice(1)}` : pattern
  if (/[*?[\]\\]/.test(expanded)) return
  const prefix = expanded.replace(/\/$/, "")
  if (isAbsolute(prefix) && resolve(prefix) === prefix) return prefix
}

function pathsOverlap(left: string, right: string) {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
}

async function gitdirRoots(source: string) {
  const [gitdir, common, inside, extra] = (
    await git(source, ["rev-parse", "--git-dir", "--git-common-dir", "--is-inside-work-tree"])
  ).split("\n")
  if (!gitdir || !common || inside !== "true" || extra !== undefined) return
  const current = isAbsolute(gitdir) ? gitdir : `${source}/${gitdir}`
  const shared = isAbsolute(common) ? common : `${source}/${common}`
  const linked = `${shared}/worktrees`
  const [currentReal, sharedReal, linkedReal] = await Promise.all([
    realpath(current),
    realpath(shared),
    realpath(linked).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    }),
  ])
  return [resolve(current), currentReal, resolve(linked), linkedReal ?? `${sharedReal}/worktrees`]
}

async function linkedConfigStable(source: string, config: Map<string, string>) {
  // Git can read or copy config.worktree in a different context at creation.
  if (config.has("extensions.worktreeconfig")) return false
  const conditions = [...config.keys()].filter((key) => key.startsWith("includeif."))
  if (conditions.length === 0) return true
  const roots = await gitdirRoots(source)
  // Only exempt simple, anchored, case-sensitive paths disjoint from BOTH contexts.
  // Even a source-only include can mask a writer setting that the linked checkout will see.
  return (
    !!roots &&
    conditions.every((key) => {
      const prefix = literalGitdirPrefix(key)
      return prefix !== undefined && roots.every((root) => !pathsOverlap(root, prefix))
    })
  )
}

/** Checkout subprocesses may leave writers behind, even if they remove their hook. */
export async function checkoutWritersAbsent(source: string, ref = "HEAD") {
  try {
    // GIT_CONFIG redirects this observation but does not redirect checkout's config.
    if (process.env.GIT_CONFIG !== undefined) return false
    // Git exposes condition directives even when they do not match, including those
    // in active nested files. Read them before checkout can execute any writers.
    const entries = (await git(source, ["config", "--includes", "--null", "--list"])).split("\0")
    const config = new Map(
      entries.filter(Boolean).map((entry) => {
        const separator = entry.indexOf("\n")
        return separator < 0 ? [entry, ""] : [entry.slice(0, separator), entry.slice(separator + 1)]
      }),
    )
    const hooksPath = config.get("core.hookspath")
    if (hooksPath !== undefined && !isAbsolute(hooksPath)) return false
    if (config.has("core.fsmonitor")) return false
    return (
      (await linkedConfigStable(source, config)) &&
      (await hookAbsent(source, "post-checkout")) &&
      (await hookAbsent(source, "post-index-change")) &&
      // Git runs this hook for reference transactions in both source and linked checkouts.
      (await hookAbsent(source, "reference-transaction")) &&
      !(await filterMayRun(source, ref, config))
    )
  } catch {
    return false
  }
}
