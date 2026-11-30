import { createHash } from "node:crypto"
import {
  constants,
  fstatSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  read,
  write,
  type Stats,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { promisify } from "node:util"
import type { AutomataStore } from "./store.ts"

const readBytes = promisify(read)
const writeBytes = promisify(write)
const sameIdentity = (left: Stats, right: Stats) => left.ino === right.ino && left.dev === right.dev

function assertStorage(directory: string, original: Stats) {
  const current = lstatSync(directory)
  if (
    !current.isDirectory() ||
    !sameIdentity(current, original) ||
    realpathSync(directory) !== directory
  )
    throw new Error("Artifact storage is not a safe directory.")
}

function storageDirectory(databasePath: string) {
  const directory = join(realpathSync(dirname(databasePath)), "artifact-files")
  try {
    mkdirSync(directory, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
  const original = lstatSync(directory)
  assertStorage(directory, original)
  return { directory, original }
}

/** Exclusive creation never truncates an edited copy or follows a leaf symlink. */
async function writeCopy(path: string, chunks: Iterable<Uint8Array>) {
  let fd: number
  try {
    fd = openSync(
      path,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return
    throw error
  }
  try {
    for (const chunk of chunks) {
      let offset = 0
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await writeBytes(fd, chunk, offset, chunk.byteLength - offset)
        if (!bytesWritten) throw new Error("The artifact file could not be written.")
        offset += bytesWritten
      }
    }
  } finally {
    closeSync(fd)
  }
}

const unchangedCopy = (before: Stats, after: Stats) =>
  after.isFile() &&
  after.nlink === 1 &&
  sameIdentity(before, after) &&
  before.size === after.size &&
  before.mtimeMs === after.mtimeMs &&
  before.ctimeMs === after.ctimeMs

async function matchesCopy(path: string, expected: string) {
  const before = lstatSync(path)
  if (!before.isFile() || before.nlink !== 1) return false
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!unchangedCopy(before, fstatSync(fd))) return false
    const hash = createHash("sha256")
    const buffer = new Uint8Array(64 * 1024)
    for (;;) {
      const { bytesRead } = await readBytes(fd, buffer, 0, buffer.byteLength, null)
      if (!bytesRead) break
      hash.update(buffer.subarray(0, bytesRead))
    }
    return unchangedCopy(before, lstatSync(path)) && hash.digest("hex") === expected
  } finally {
    closeSync(fd)
  }
}

/** Writes only new files in plugin storage; edited copies are never replaced. */
export async function materializeArtifact(
  store: AutomataStore,
  databasePath: string,
  id: string,
  revision: number,
): Promise<string> {
  const artifact = store.artifactByID(id)
  if (!artifact || !store.hasRevision(id, revision)) throw new Error("Artifact revision not found.")
  const { directory, original } = storageDirectory(databasePath)
  const name =
    basename(artifact.name.replaceAll("\\", "/"))
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .replace(/^\.+/, "")
      .slice(0, 120) || "artifact"
  const key = createHash("sha256").update(id).digest("hex")
  const digest = createHash("sha256")
  for (const chunk of store.artifactContent(id, revision)) digest.update(chunk)
  const expected = digest.digest("hex")
  for (let attempt = 0; attempt < 10000; attempt++) {
    const path = join(directory, `${key}-r${revision}-${attempt}-${name}`)
    // No async gap between directory validation and opening the leaf.
    assertStorage(directory, original)
    await writeCopy(path, store.artifactContent(id, revision))
    assertStorage(directory, original)
    if (!(await matchesCopy(path, expected))) continue
    assertStorage(directory, original)
    return path
  }
  throw new Error("Too many edited copies of this artifact.")
}
