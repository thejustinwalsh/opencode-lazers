import { lstat } from "node:fs/promises"
import { isAbsolute } from "node:path"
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

/** Checkout subprocesses may leave writers behind, even if they remove their hook. */
export async function checkoutWritersAbsent(source: string, ref = "HEAD") {
  try {
    const entries = (await git(source, ["config", "--null", "--list"])).split("\0")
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
      (await hookAbsent(source, "post-checkout")) &&
      (await hookAbsent(source, "post-index-change")) &&
      !(await filterMayRun(source, ref, config))
    )
  } catch {
    return false
  }
}
