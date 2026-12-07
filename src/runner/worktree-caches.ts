import { constants } from "node:fs"
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
} from "node:fs/promises"
import { FFIType, dlopen } from "bun:ffi"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { worktreeCopyOnWriteOption } from "../projects/setting-schemas.ts"
import { gitAsync as git } from "./artifacts.ts"
import { cloneNativeWorktreeFile, shareableNativeWorktreeAdmin } from "./worktree-cow.ts"

async function warmCacheDirectory(
  source: string,
  target: string,
  root: string,
  cloneFile: typeof copyFile,
) {
  await mkdir(target)
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.isDirectory()) await warmCacheDirectory(from, to, root, cloneFile)
    else if (entry.isFile()) await cloneNativeWorktreeFile(from, to, cloneFile)
    else if (entry.isSymbolicLink()) {
      const link = await readlink(from)
      const path = relative(root, resolve(dirname(from), link))
      if (isAbsolute(link) || path === ".." || path.startsWith(`..${sep}`))
        throw new Error("External cache link")
      await symlink(link, to)
    } else throw new Error("Unsupported cache entry")
  }
}

const RENAME_EXCL = 0x00000004
const RENAME_NOREPLACE = 0x00000001
const AT_FDCWD = -100

/** Publish a complete staged directory atomically, refusing even an empty existing target. */
export function publishCacheDirectoryNoReplace(staged: string, target: string) {
  if (process.platform === "darwin") {
    const library = dlopen("/usr/lib/libSystem.B.dylib", {
      renamex_np: {
        args: [FFIType.cstring, FFIType.cstring, FFIType.uint32_t],
        returns: FFIType.int32_t,
      },
    })
    try {
      if (library.symbols.renamex_np(staged, target, RENAME_EXCL) !== 0)
        throw new Error("Atomic no-replace cache publication failed")
    } finally {
      library.close()
    }
    return
  }
  if (process.platform !== "linux")
    throw new Error("Atomic no-replace cache publication is unavailable on this platform")
  const library = dlopen("libc.so.6", {
    renameat2: {
      args: [FFIType.int32_t, FFIType.cstring, FFIType.int32_t, FFIType.cstring, FFIType.uint32_t],
      returns: FFIType.int32_t,
    },
  })
  try {
    if (library.symbols.renameat2(AT_FDCWD, staged, AT_FDCWD, target, RENAME_NOREPLACE) !== 0)
      throw new Error("Atomic no-replace cache publication failed")
  } finally {
    library.close()
  }
}

type CachePublisher = (staged: string, target: string) => void | Promise<void>

type NativeWorktreeCacheDependencies = {
  cloneFile?: typeof copyFile
  publish?: CachePublisher
}

async function cachePublicationTarget(directory: string, path: string) {
  const parts = path.split("/")
  let parent = directory
  if ((await realpath(parent)) !== parent) throw new Error("Unsafe cache parent")
  for (const [index, part] of parts.slice(0, -1).entries()) {
    const next = join(parent, part)
    const existing = await lstat(next).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return undefined
    })
    if (!existing) return { parent, target: next, suffix: parts.slice(index + 1) }
    if (!existing.isDirectory() || (await realpath(next)) !== next)
      throw new Error("Unsafe cache parent")
    parent = next
  }
  return { parent, target: join(directory, path), suffix: [] }
}

async function seedCachePath(
  source: string,
  directory: string,
  admin: string,
  path: string,
  cloneFile: typeof copyFile,
  publish: CachePublisher,
) {
  const from = join(source, path)
  const target = join(directory, path)
  if (
    !(
      await lstat(from).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
        return undefined
      })
    )?.isDirectory() ||
    (await realpath(from)) !== from ||
    (await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return undefined
    }))
  )
    return
  if (
    !(await git(directory, ["check-ignore", "--", `${path}/`]).catch(() => "")) ||
    (await git(directory, ["ls-files", "--", path])).length
  )
    return

  const scratch = await mkdtemp(join(admin, "lazers-cache-"))
  const staged = join(scratch, "content")
  try {
    const { parent, target: publishTarget, suffix } = await cachePublicationTarget(directory, path)
    const stagedCache = join(staged, ...suffix)
    if (suffix.length) await mkdir(dirname(stagedCache), { recursive: true })
    await warmCacheDirectory(from, stagedCache, from, cloneFile)
    if ((await realpath(parent)) !== parent) throw new Error("Unsafe cache parent")
    if ((await stat(parent)).dev !== (await stat(admin)).dev)
      throw new Error("Cache stage and destination are on different filesystems")
    // Publish at the first missing component: unsupported rename or a concurrent creator
    // must not leave partial parent directories behind.
    await publish(staged, publishTarget)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

/**
 * Seed only ignored caches, after the caller proves native start was absent before and after
 * creation. Full caches stay in same-volume Git-admin scratch until atomic no-replace publish.
 */
export async function seedNativeWorktreeCaches(
  source: string,
  directory: string,
  option: unknown,
  dependencies: NativeWorktreeCacheDependencies = {},
) {
  const configured = worktreeCopyOnWriteOption(option)
  if (
    (process.platform !== "darwin" && process.platform !== "linux") ||
    !configured?.enabled ||
    !configured.caches.length ||
    resolve(dirname(directory)) !== resolve(`${source}.worktrees`)
  )
    return
  try {
    const admin = await shareableNativeWorktreeAdmin(source, directory)
    if (!admin) return
    if (
      (await git(source, ["rev-parse", "HEAD"])) !==
        (await git(directory, ["rev-parse", "HEAD"])) ||
      (await git(source, ["status", "--porcelain", "--untracked-files=no"])).trim()
    )
      return
    const temporary = await mkdtemp(join(admin, "lazers-cache-probe-"))
    try {
      try {
        await cloneNativeWorktreeFile(
          join(admin, "HEAD"),
          join(temporary, "probe"),
          dependencies.cloneFile,
        )
      } catch {
        return
      }
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
    for (const path of configured.caches)
      try {
        await seedCachePath(
          source,
          directory,
          admin,
          path,
          dependencies.cloneFile ?? copyFile,
          dependencies.publish ?? publishCacheDirectoryNoReplace,
        )
      } catch (error) {
        process.emitWarning(
          `LAZERS kept the native cache at ${join(directory, path)} after skipping cache sharing: ${String(error)}`,
        )
      }
  } catch (error) {
    process.emitWarning(
      `LAZERS kept the native worktree at ${directory} after skipping cache sharing: ${String(error)}`,
    )
  }
}
