import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { mkdir, readdir, rm, stat } from "node:fs/promises"
import { dirname, join, resolve, sep } from "node:path"

/**
 * The folder of one on-demand run: `<data directory>/automata/<automata id>/<run id>`. The run owns
 * it; nothing else is ever removed. Its path is recorded before it exists, so a restart between the
 * two finds it.
 */
export const automataRoot = (databasePath: string) => join(dirname(databasePath), "automata")

export const runDirectory = (root: string, automataID: string, runID: string) =>
  join(root, automataID, runID)

/** The Automata and run whose folder holds a path, when the path is inside one. */
export function ownedRunFolder(
  root: string,
  path: string,
): { automataID: string; runID: string } | undefined {
  if (!path.startsWith(root + sep)) return undefined
  const [automataID, runID] = path.slice(root.length + 1).split(sep)
  return automataID && runID ? { automataID, runID } : undefined
}

export async function createRunDirectory(directory: string) {
  await mkdir(directory, { recursive: true })
}

export async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then(
    (entry) => entry.isDirectory(),
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return false
      throw error
    },
  )
}

/** Whether a path is a folder or below it. */
export const isWithin = (folder: string, path: string) =>
  resolve(path) === resolve(folder) || resolve(path).startsWith(resolve(folder) + sep)

async function contentHash(path: string): Promise<string> {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest("hex")
}

/** The files in the folder whose bytes are not kept as an artifact, relative to it. */
export async function unsavedFiles(
  directory: string,
  isSaved: (sha256: string) => boolean,
): Promise<string[]> {
  const unsaved: string[] = []
  const walk = async (path: string, relative: string) => {
    const entries = await readdir(path, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return []
        throw error
      },
    )
    for (const entry of entries) {
      const child = join(path, entry.name)
      const name = relative ? `${relative}/${entry.name}` : entry.name
      if (entry.isDirectory()) await walk(child, name)
      // A link or device is not content an artifact can hold.
      else if (!entry.isFile()) unsaved.push(name)
      else if (!isSaved(await contentHash(child))) unsaved.push(name)
    }
  }
  await walk(directory, "")
  return unsaved
}

/** Remove a run folder LAZERS made under `root`; any other path is refused. */
export async function removeRunDirectory(root: string, directory: string) {
  const inside = directory.startsWith(root + sep) ? directory.slice(root.length + 1) : ""
  const parts = inside.split(sep)
  if (parts.length !== 2 || parts.some((part) => !part || part === "." || part === ".."))
    throw new Error(`${directory} is not an Automata run folder`)
  await rm(directory, { recursive: true, force: true })
}
