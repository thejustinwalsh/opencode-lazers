import { constants } from "node:fs"
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  stat,
} from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { z } from "zod"
import { gitAsync as git } from "./artifacts.ts"

const options = z.union([
  z.boolean(),
  z.strictObject({
    caches: z.array(
      z
        .string()
        .min(1)
        .refine(
          (path) =>
            !isAbsolute(path) &&
            !path.includes("\\") &&
            path
              .split("/")
              .every(
                (part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git",
              ),
        ),
    ),
  }),
])

async function clone(source: string, destination: string) {
  await copyFile(source, destination, constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL)
}

async function identical(left: string, right: string) {
  const first = await open(left, "r")
  try {
    const second = await open(right, "r")
    try {
      const a = Buffer.allocUnsafe(65536)
      const b = Buffer.allocUnsafe(65536)
      for (;;) {
        const [x, y] = await Promise.all([first.read(a), second.read(b)])
        if (
          x.bytesRead !== y.bytesRead ||
          !a.subarray(0, x.bytesRead).equals(b.subarray(0, y.bytesRead))
        )
          return false
        if (!x.bytesRead) return true
      }
    } finally {
      await second.close()
    }
  } finally {
    await first.close()
  }
}

async function shareCheckout(source: string, directory: string, scratch: string) {
  const candidate = join(scratch, "clone")
  for (const path of (await git(directory, ["ls-files", "-z"])).split("\0")) {
    if (!path) continue
    const reference = join(source, path)
    const target = join(directory, path)
    try {
      const original = await lstat(reference)
      const expected = await lstat(target)
      if (
        !original.isFile() ||
        !expected.isFile() ||
        original.size !== expected.size ||
        !expected.size
      )
        continue
      if ((await realpath(reference)) !== reference || (await realpath(target)) !== target) continue
      await clone(reference, candidate)
      if (await identical(candidate, target)) {
        await chmod(candidate, expected.mode & 0o777)
        const current = await lstat(target)
        if (current.ino === expected.ino && current.ctimeMs === expected.ctimeMs)
          await rename(candidate, target)
      }
    } catch {
      continue
    } finally {
      await rm(candidate, { force: true })
    }
  }
}

async function warmDirectory(source: string, target: string, root: string) {
  await mkdir(target)
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.isDirectory()) await warmDirectory(from, to, root)
    else if (entry.isFile()) await clone(from, to)
    else if (entry.isSymbolicLink()) {
      const link = await readlink(from)
      const path = relative(root, resolve(dirname(from), link))
      if (isAbsolute(link) || path === ".." || path.startsWith(".." + sep))
        throw new Error("External cache link")
      await symlink(link, to)
    } else throw new Error("Unsupported cache entry")
  }
}

async function shareNativeCheckout(source: string, directory: string, caches: string[]) {
  const admin = (await git(directory, ["rev-parse", "--absolute-git-dir"])).trim()
  const hook = (
    await git(source, ["rev-parse", "--path-format=absolute", "--git-path", "hooks/post-checkout"])
  ).trim()
  const sparse = await git(source, ["config", "--type=bool", "--get", "core.sparseCheckout"]).catch(
    () => "",
  )
  if (
    sparse.trim() === "true" ||
    (await lstat(hook).catch(() => undefined)) ||
    (await git(directory, ["ls-tree", "HEAD", "--", ".gitmodules"])).trim()
  )
    return
  if (
    (await stat(source)).dev !== (await stat(directory)).dev ||
    (await stat(admin)).dev !== (await stat(directory)).dev
  )
    return
  const temporary = await mkdtemp(join(admin, "lazers-checkout-"))
  try {
    try {
      await clone(join(admin, "HEAD"), join(temporary, "probe"))
    } catch {
      return
    }
    await shareCheckout(source, directory, temporary)
    if (
      caches.length &&
      (await git(source, ["rev-parse", "HEAD"])) ===
        (await git(directory, ["rev-parse", "HEAD"])) &&
      !(await git(source, ["status", "--porcelain", "--untracked-files=no"])).trim()
    ) {
      for (const path of caches) {
        const from = join(source, path)
        const target = join(directory, path)
        if (
          !(await lstat(from).catch(() => undefined))?.isDirectory() ||
          (await realpath(from)) !== from ||
          (await lstat(target).catch(() => undefined))
        )
          continue
        if (
          !(await git(directory, ["check-ignore", "--", path + "/"]).catch(() => "")) ||
          (await git(directory, ["ls-files", "--", path])).length
        )
          continue
        const scratch = await mkdtemp(join(temporary, "cache-"))
        const cache = join(scratch, "content")
        try {
          await warmDirectory(from, cache, from)
          let parent = directory
          for (const part of path.split("/").slice(0, -1)) {
            parent = join(parent, part)
            const existing = await lstat(parent).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error
            })
            if (!existing) await mkdir(parent)
            else if (!existing.isDirectory()) throw new Error("Unsafe cache parent")
          }
          if ((await realpath(parent)) === parent) await rename(cache, target)
        } catch {
          continue
        }
      }
    }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

export async function shareNewWorktree(
  source: string,
  directory: string,
  option: unknown,
  canShare: () => Promise<boolean>,
) {
  if (!option || dirname(directory) !== source + ".worktrees") return
  const configured = options.safeParse(option)
  if (!configured.success || !configured.data) return
  try {
    if (await canShare())
      await shareNativeCheckout(
        source,
        directory,
        configured.data === true ? ["node_modules"] : configured.data.caches,
      )
  } catch (error) {
    process.emitWarning(
      `LAZERS kept the native checkout at ${directory} after skipping file sharing: ${String(error)}`,
    )
  }
}
