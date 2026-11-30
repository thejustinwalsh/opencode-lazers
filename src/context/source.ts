import { Buffer } from "node:buffer"
import { constants } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import { isAbsolute, join, relative } from "node:path"

export const MAX_SOURCE_BYTES = 512 * 1024

export class SourceSizeLimitError extends Error {
  constructor() {
    super("Source exceeds the requested byte bound")
    this.name = "SourceSizeLimitError"
  }
}

const confidential = (path: string) =>
  /(^|\/)(?:\.env(?:\..*)?|\.netrc|\.npmrc|\.pypirc|\.dockerconfigjson|[^/]*\.(?:pem|key|p12|pfx|keystore)|id_(?:rsa|ed25519)|credentials?(?:\.[^/]*)?|secrets?(?:\.[^/]*)?)$/i.test(
    path,
  ) && !/(?:^|\/)\.env\.example$/.test(path)

export function validSourcePath(path: string): boolean {
  return (
    path.length <= 1024 &&
    !isAbsolute(path) &&
    !path.split("/").some((part) => part === ".." || part === ".") &&
    !confidential(path)
  )
}

/** Reads a bounded current source file; reject symlinks and metadata changes across the read. */
export async function readSource(
  root: string,
  path: string,
  maxBytes = MAX_SOURCE_BYTES,
): Promise<string> {
  if (isAbsolute(path) || path.split("/").some((part) => part === ".." || part === "."))
    throw new Error("Invalid source path")
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid source bound")
  const byteLimit = Math.min(maxBytes, MAX_SOURCE_BYTES)
  let parent = root
  for (const part of path.split("/")) {
    parent = join(parent, part)
    if ((await lstat(parent)).isSymbolicLink()) throw new Error("Symlink source is excluded")
  }
  const absolute = join(root, path)
  const actual = await realpath(absolute)
  if (relative(root, actual).startsWith("..") || isAbsolute(relative(root, actual)))
    throw new Error("Source escaped workspace")
  const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const before = await handle.stat()
    if (!before.isFile()) throw new Error("Source is not a regular file")
    if (before.size > byteLimit) throw new SourceSizeLimitError()
    const bytes = Buffer.alloc(before.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, null)
      if (!bytesRead) break
      offset += bytesRead
    }
    const after = await handle.stat()
    const linked = await lstat(absolute)
    if (
      after.size !== offset ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ino !== linked.ino ||
      before.dev !== linked.dev ||
      (await realpath(absolute)) !== actual
    )
      throw new Error("Source changed while collecting")
    const value = bytes.subarray(0, offset)
    if (value.includes(0)) throw new Error("Binary source is excluded")
    return new TextDecoder("utf-8", { fatal: true }).decode(value)
  } finally {
    await handle.close()
  }
}
