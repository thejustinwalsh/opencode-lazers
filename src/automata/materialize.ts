import { createHash } from "node:crypto"
import { constants, createReadStream } from "node:fs"
import { lstat, mkdir, open, realpath } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import type { AutomataStore } from "./store.ts"

/** Writes only new files in plugin storage; edited copies are never replaced. */
export async function materializeArtifact(
  store: AutomataStore,
  databasePath: string,
  id: string,
  revision: number,
): Promise<string> {
  const artifact = store.artifactByID(id)
  if (!artifact || !store.hasRevision(id, revision)) throw new Error("Artifact revision not found.")
  const parent = await realpath(dirname(databasePath))
  const directory = join(parent, "artifact-files")
  await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error
  })
  const directoryStat = await lstat(directory)
  if (
    !directoryStat.isDirectory() ||
    directoryStat.isSymbolicLink() ||
    (await realpath(directory)) !== directory
  )
    throw new Error("Artifact storage is not a safe directory.")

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
    try {
      const file = await open(
        path,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      )
      try {
        for (const chunk of store.artifactContent(id, revision)) await file.writeFile(chunk)
      } finally {
        await file.close()
      }
      return path
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
    const stat = await lstat(path)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue
    const hash = createHash("sha256")
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const opened = await handle.stat()
      if (
        !opened.isFile() ||
        opened.nlink !== 1 ||
        opened.ino !== stat.ino ||
        opened.dev !== stat.dev
      )
        continue
      for await (const chunk of createReadStream(path, { fd: handle.fd, autoClose: false }))
        hash.update(chunk)
    } finally {
      await handle.close()
    }
    const after = await lstat(path)
    if (
      after.isFile() &&
      !after.isSymbolicLink() &&
      after.nlink === 1 &&
      after.ino === stat.ino &&
      after.dev === stat.dev &&
      hash.digest("hex") === expected
    )
      return path
  }
  throw new Error("Too many edited copies of this artifact.")
}
