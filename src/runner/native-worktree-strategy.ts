import { copyFile, realpath, stat } from "node:fs/promises"
import { resolve } from "node:path"
import { Effect } from "effect"
import type { WorktreeDefinition } from "@opencode/plugin/effect/worktree"
import type { WorktreeEntry } from "@opencode/plugin/worktree"
import { Worktree } from "@opencode/schema/worktree"
import { checkoutWritersAbsent } from "./worktree-checkout-writers.ts"
import { shareNativeWorktree } from "./worktree-cow.ts"

async function git(directory: string, args: string[], signal: AbortSignal) {
  if (signal.aborted) throw new DOMException("The operation was aborted", "AbortError")
  const child = Bun.spawn(["git", ...args], {
    cwd: directory,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const abort = () => child.kill()
  signal.addEventListener("abort", abort, { once: true })
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (signal.aborted) throw new DOMException("The operation was aborted", "AbortError")
    if (exitCode !== 0) {
      const message = stderr.trim() || stdout.trim() || "Git failed"
      throw new Worktree.OperationError({
        message,
        forceRequired:
          args[1] === "remove" && /contains modified or untracked files|is dirty/i.test(message),
      })
    }
    return stdout.trimEnd()
  } finally {
    signal.removeEventListener("abort", abort)
  }
}

/** Git-compatible strategy that performs the optional, safe CoW step before native start. */
export function nativeCopyOnWriteGitStrategy(input: {
  projectDirectory: string
  copyOnWriteOption: unknown
  enabled?(): boolean
  cloneFile?: typeof copyFile
}): WorktreeDefinition {
  return {
    id: "git",
    create: (request) =>
      Effect.tryPromise({
        try: async (signal) => {
          const enabled = (() => {
            try {
              return input.enabled?.() !== false
            } catch {
              return false
            }
          })()
          const canShare =
            enabled &&
            resolve(request.sourceDirectory) === resolve(input.projectDirectory) &&
            (await checkoutWritersAbsent(request.sourceDirectory, request.branch))
          await git(
            request.sourceDirectory,
            ["worktree", "add", "--detach", "--", request.directory, request.branch ?? "HEAD"],
            signal,
          )
          const directory = await realpath(request.directory)
          if (canShare)
            await shareNativeWorktree(
              request.sourceDirectory,
              directory,
              input.copyOnWriteOption,
              input.cloneFile,
            )
          return { directory }
        },
        catch: (error) => error,
      }),
    remove: (request) =>
      Effect.tryPromise({
        try: async (signal) => {
          const commonDirectory = await git(
            request.directory,
            ["rev-parse", "--path-format=absolute", "--git-common-dir"],
            signal,
          )
          await git(
            commonDirectory,
            ["worktree", "remove", ...(request.force ? ["--force"] : []), "--", request.directory],
            signal,
          )
        },
        catch: (error) => error,
      }),
    list: (sourceDirectory) =>
      Effect.tryPromise({
        try: async (signal) => {
          const output = await git(
            sourceDirectory,
            ["worktree", "list", "--porcelain", "-z"],
            signal,
          )
          const paths = output
            .split("\0")
            .filter((line) => line.startsWith("worktree "))
            .map((line) => line.slice("worktree ".length))
          const entries: WorktreeEntry[] = []
          for (const [index, path] of paths.entries()) {
            const directory = await realpath(resolve(path)).catch(() => undefined)
            if (!directory || !(await stat(directory).catch(() => undefined))?.isDirectory())
              continue
            entries.push({ directory, type: index === 0 ? "root" : "worktree" })
          }
          return entries
        },
        catch: (error) => error,
      }),
  }
}
