import { constants } from "node:fs"
import { chmod, copyFile, lstat, mkdtemp, open, realpath, rename, rm, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { gitAsync as git } from "./artifacts.ts"
import { worktreeCopyOnWriteOption } from "../projects/setting-schemas.ts"

export async function cloneNativeWorktreeFile(
  source: string,
  destination: string,
  cloneFile: typeof copyFile = copyFile,
) {
  await cloneFile(source, destination, constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL)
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

async function shareTrackedFile(
  reference: string,
  target: string,
  candidate: string,
  cloneFile: typeof copyFile,
) {
  const original = await lstat(reference)
  const expected = await lstat(target)
  if (!original.isFile() || !expected.isFile() || original.size !== expected.size || !expected.size)
    return
  if ((await realpath(reference)) !== reference || (await realpath(target)) !== target) return
  await cloneNativeWorktreeFile(reference, candidate, cloneFile)
  if (!(await identical(candidate, target))) return
  await chmod(candidate, expected.mode & 0o777)
  const current = await lstat(target)
  if (current.ino === expected.ino && current.ctimeMs === expected.ctimeMs)
    await rename(candidate, target)
}

async function shareCheckout(
  source: string,
  directory: string,
  scratch: string,
  cloneFile: typeof copyFile,
) {
  const candidate = join(scratch, "clone")
  for (const path of (await git(directory, ["ls-files", "-z"])).split("\0")) {
    if (!path) continue
    try {
      await shareTrackedFile(join(source, path), join(directory, path), candidate, cloneFile)
    } catch {
      continue
    } finally {
      await rm(candidate, { force: true })
    }
  }
}

/** A checkout hook may leave a writer running even if it removes itself during checkout. */
export async function checkoutHookAbsent(source: string) {
  try {
    const hook = await git(source, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "hooks/post-checkout",
    ])
    return await lstat(hook).then(
      () => false,
      (error: NodeJS.ErrnoException) => error.code === "ENOENT",
    )
  } catch {
    return false
  }
}

export async function shareableNativeWorktreeAdmin(source: string, directory: string) {
  const sparse = await git(source, ["config", "--type=bool", "--get", "core.sparseCheckout"]).catch(
    () => "",
  )
  if (
    sparse.trim() === "true" ||
    !(await checkoutHookAbsent(source)) ||
    (await git(directory, ["ls-tree", "HEAD", "--", ".gitmodules"])).trim()
  )
    return
  const admin = (await git(directory, ["rev-parse", "--absolute-git-dir"])).trim()
  const { dev } = await stat(directory)
  if ((await stat(source)).dev === dev && (await stat(admin)).dev === dev) return admin
}

async function shareNativeCheckout(source: string, directory: string, cloneFile: typeof copyFile) {
  const admin = await shareableNativeWorktreeAdmin(source, directory)
  if (!admin) return
  const temporary = await mkdtemp(join(admin, "lazers-checkout-"))
  try {
    try {
      await cloneNativeWorktreeFile(join(admin, "HEAD"), join(temporary, "probe"), cloneFile)
    } catch {
      return
    }
    await shareCheckout(source, directory, temporary, cloneFile)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

export async function shareNativeWorktree(
  source: string,
  directory: string,
  option: unknown,
  cloneFile: typeof copyFile = copyFile,
) {
  const configured = worktreeCopyOnWriteOption(option)
  if (!configured?.enabled) return
  try {
    await shareNativeCheckout(source, directory, cloneFile)
  } catch (error) {
    process.emitWarning(
      `LAZERS kept the native checkout at ${directory} after skipping tracked-file sharing: ${String(error)}`,
    )
  }
}
