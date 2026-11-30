import { readdir, stat } from "node:fs/promises"
import { join } from "node:path"

async function stagedFiles(root: string, prefix = ""): Promise<string[]> {
  const files: string[] = []
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    // npm/Bun consume this packing control file; it is not a runtime payload.
    if (entry.name === ".npmignore") continue
    if (!prefix && ["node_modules", "bun.lock", "bun.lockb"].includes(entry.name)) continue
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) files.push(...(await stagedFiles(root, path)))
    else if (entry.isFile()) files.push(path)
    else throw new Error(`Unexpected release payload link: ${path}`)
  }
  return files.sort()
}

/** Check declared payload, not staging-only files npm's `files` list intentionally omits. */
export async function releaseInventory(root: string): Promise<string[]> {
  const manifest = await Bun.file(join(root, "package.json")).json()
  const patterns: string[] = manifest.files
  const always = new Set(["package.json", "README.md", "LICENSE", "LICENSE.md"])
  return (await stagedFiles(root)).filter(
    (file) =>
      always.has(file) ||
      patterns.some(
        (pattern) =>
          file === pattern || file.startsWith(`${pattern}/`) || new Bun.Glob(pattern).match(file),
      ),
  )
}

export async function assertInstalledInventory(
  staged: string,
  installed: string,
  inventory: readonly string[],
) {
  for (const file of inventory) {
    const source = await stat(join(staged, file))
    const target = await stat(join(installed, file)).catch(() => undefined)
    if (!target?.isFile() || target.size !== source.size)
      throw new Error(`Missing or truncated installed package file: ${file}`)
  }
}
