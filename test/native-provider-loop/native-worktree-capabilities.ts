import { constants } from "node:fs"
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { FFIType, dlopen, read } from "bun:ffi"

type RenameNoReplace = {
  rename(source: string, target: string): { result: number; errno: number }
  close(): void
}

const unsupportedCloneCodes = new Set([
  "EINVAL",
  "ENODEV",
  "ENOSYS",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOTTY",
  "EXDEV",
])

function errorCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined
}

function noReplaceOperation(): RenameNoReplace | undefined {
  if (process.platform === "darwin") {
    const library = dlopen("/usr/lib/libSystem.B.dylib", {
      renamex_np: {
        args: [FFIType.cstring, FFIType.cstring, FFIType.uint32_t],
        returns: FFIType.int32_t,
      },
      __error: { args: [], returns: FFIType.ptr },
    })
    return {
      rename: (source, target) => {
        const result = library.symbols.renamex_np(source, target, 0x00000004)
        const pointer = library.symbols.__error()
        if (pointer === null) throw new Error("Darwin did not expose errno for the rename probe")
        return { result, errno: read.i32(pointer) }
      },
      close: () => library.close(),
    }
  }
  if (process.platform === "linux") {
    const library = dlopen("libc.so.6", {
      renameat2: {
        args: [
          FFIType.int32_t,
          FFIType.cstring,
          FFIType.int32_t,
          FFIType.cstring,
          FFIType.uint32_t,
        ],
        returns: FFIType.int32_t,
      },
      __errno_location: { args: [], returns: FFIType.ptr },
    })
    return {
      rename: (source, target) => {
        const result = library.symbols.renameat2(-100, source, -100, target, 0x00000001)
        const pointer = library.symbols.__errno_location()
        if (pointer === null) throw new Error("Linux did not expose errno for the rename probe")
        return { result, errno: read.i32(pointer) }
      },
      close: () => library.close(),
    }
  }
}

function availableNoReplaceOperation() {
  try {
    return noReplaceOperation()
  } catch (error) {
    // The libc or its rename symbol can be absent. Other probe errors must fail the test.
    const symbol = process.platform === "darwin" ? "renamex_np" : "renameat2"
    if (errorCode(error) === "ERR_DLOPEN_FAILED") return
    if (
      errorCode(error) === "ERR_INVALID_ARG_TYPE" &&
      error instanceof Error &&
      error.message.startsWith(`Symbol "${symbol}" not found`)
    )
      return
    throw error
  }
}

function knownNoReplaceUnavailable(errno: number) {
  return process.platform === "linux"
    ? [22, 38, 95].includes(errno)
    : [22, 45, 78, 102].includes(errno)
}

/** Probe forced reflink and atomic no-replace behavior independently on the fixture volume. */
export async function probeNativeWorktreeStorage(
  sourceFile: string,
  scratchParent: string,
): Promise<{ forcedClone: boolean; atomicNoReplace: boolean }> {
  const scratch = await mkdtemp(join(scratchParent, "worktree-storage-probe-"))
  try {
    if ((await stat(sourceFile)).dev !== (await stat(scratch)).dev)
      throw new Error("Native worktree capability probe is not on the fixture volume")

    let forcedClone = false
    try {
      const clone = join(scratch, "clone")
      await copyFile(sourceFile, clone, constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL)
      const [source, target] = await Promise.all([stat(sourceFile), stat(clone)])
      if (source.ino === target.ino)
        throw new Error("Forced clone probe did not create a new inode")
      forcedClone = true
    } catch (error) {
      if (!unsupportedCloneCodes.has(errorCode(error) ?? "")) throw error
    }

    const operation = availableNoReplaceOperation()
    if (!operation) return { forcedClone, atomicNoReplace: false }
    try {
      const staged = join(scratch, "staged")
      const published = join(scratch, "published")
      await mkdir(staged)
      await writeFile(join(staged, "payload"), "complete staged tree")
      const publishResult = operation.rename(staged, published)
      if (publishResult.result !== 0) {
        if (knownNoReplaceUnavailable(publishResult.errno))
          return { forcedClone, atomicNoReplace: false }
        throw new Error(`No-replace probe failed with errno ${publishResult.errno}`)
      }
      if ((await readFile(join(published, "payload"), "utf8")) !== "complete staged tree")
        throw new Error("No-replace probe did not publish the complete staged tree")

      const conflictStage = join(scratch, "conflict-staged")
      const emptyTarget = join(scratch, "empty-target")
      await mkdir(conflictStage)
      await writeFile(join(conflictStage, "payload"), "preserve staged tree")
      await mkdir(emptyTarget)
      const conflictResult = operation.rename(conflictStage, emptyTarget)
      if (conflictResult.result === 0)
        throw new Error("No-replace probe replaced an existing empty destination")
      if (conflictResult.errno !== 17)
        throw new Error(`No-replace conflict probe failed with errno ${conflictResult.errno}`)
      if (
        (await readdir(emptyTarget)).length !== 0 ||
        (await readFile(join(conflictStage, "payload"), "utf8")) !== "preserve staged tree"
      )
        throw new Error("No-replace conflict probe changed the staged or destination tree")
      return { forcedClone, atomicNoReplace: true }
    } finally {
      operation.close()
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
