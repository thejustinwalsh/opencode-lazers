import { readFile, realpath, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, posix, relative, resolve, sep } from "node:path"

/**
 * The mutation runtime the instrumented files carry. Fallow's prelude asks
 * `globalThis.__fallowMutation` whether a mutant is active (`a`) and reports a reached site (`c`).
 * This defines that object from the test process environment, so it works under whatever runner
 * the project's own test command starts (Bun, Vitest workers, the Node test runner) without a
 * preload, config change or replaced mock: `LAZERS_FALLOW_MUTANT` names the one active mutant and
 * `LAZERS_FALLOW_HITS` is a file that receives each reached mutant id once per process.
 */
export const MUTANT_ENV = "LAZERS_FALLOW_MUTANT"
export const HITS_ENV = "LAZERS_FALLOW_HITS"

const RUNTIME =
  ";globalThis.__fallowMutation ??= (() => { const p = globalThis.process; const env = (p && p.env) || {};" +
  ` const active = env.${MUTANT_ENV} || ""; const out = env.${HITS_ENV}; let fs;` +
  ' try { fs = out && p.getBuiltinModule ? p.getBuiltinModule("node:fs") : undefined } catch {}' +
  ' if (fs) { try { fs.appendFileSync(out, "#loaded\\n") } catch {} }' +
  " const seen = new Set(); const hit = (id) => { if (fs && !seen.has(id)) { seen.add(id);" +
  ' try { fs.appendFileSync(out, id + "\\n") } catch {} } };' +
  " return { a: (id) => { hit(id); return id === active }, c: hit } })();"

/** The last function of Fallow's prelude (`fallow_mutation::PRELUDE`); the runtime follows it. */
const PRELUDE_END =
  "function __fallow_m_c(id) { const m = globalThis.__fallowMutation; if (m) m.c(id); }"

/** Instrumented text with the runtime after the prelude, or undefined when there is no prelude. */
export function withRuntime(code: string): string | undefined {
  const at = code.indexOf(PRELUDE_END)
  if (at < 0) return undefined
  const end = at + PRELUDE_END.length
  return `${code.slice(0, end)}${RUNTIME}${code.slice(end)}`
}

/**
 * The only filesystem access the audit grants for source changes: files that already exist inside
 * one worktree root, by root-relative path, after resolving symlinks. Originals are kept so every
 * write can be undone; `restore` writes them back.
 */
export class ScopedSourceFiles {
  private readonly originals = new Map<string, Buffer>()
  private constructor(private readonly root: string) {}

  /**
   * The one spelling of a root-relative path (`./a.ts` and `a.ts` are the same file), refused when
   * it is absolute or leaves the root. Requested files and line-filter keys both pass through it,
   * so a filter always binds to the file it names.
   */
  static canonical(path: string): string {
    if (isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path))
      throw new Error(`Refused absolute source path: ${path}`)
    const normal = posix.normalize(path.replaceAll("\\", "/"))
    if (normal === "." || normal === ".." || normal.startsWith("../"))
      throw new Error(`Refused source path outside the audit worktree: ${path}`)
    return normal
  }

  static async open(root: string): Promise<ScopedSourceFiles> {
    return new ScopedSourceFiles(await realpath(root))
  }

  /** The real path of `path`, refused when it leaves the root or does not exist. */
  async resolve(path: string): Promise<string> {
    if (isAbsolute(path)) throw new Error(`Refused absolute source path: ${path}`)
    const target = resolve(this.root, path)
    const real = await realpath(target).catch(() => {
      throw new Error(`Refused missing source path: ${path}`)
    })
    const parent = await realpath(dirname(target))
    for (const candidate of [real, parent]) {
      const offset = relative(this.root, candidate)
      if (offset === ".." || offset.startsWith(`..${sep}`) || isAbsolute(offset))
        throw new Error(`Refused source path outside the audit worktree: ${path}`)
    }
    return real
  }

  async read(path: string): Promise<string> {
    return readFile(await this.resolve(path), "utf8")
  }

  async write(path: string, text: string): Promise<void> {
    const real = await this.resolve(path)
    if (!this.originals.has(path)) this.originals.set(path, await readFile(real))
    await writeFile(real, text)
  }

  /** Paths written and not yet restored. */
  get changed(): string[] {
    return [...this.originals.keys()]
  }

  /** Writes every original back; returns the paths it could not restore, with the reason. */
  async restore(): Promise<Array<{ path: string; reason: string }>> {
    const failed: Array<{ path: string; reason: string }> = []
    for (const [path, original] of this.originals) {
      try {
        await writeFile(await this.resolve(path), original)
        this.originals.delete(path)
      } catch (error) {
        failed.push({ path, reason: error instanceof Error ? error.message : String(error) })
      }
    }
    return failed
  }
}
