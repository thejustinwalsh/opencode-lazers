import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { AuditHistory } from "../../src/audit/history.ts"
import type { ProofWorkspace } from "../../src/projects/profile-proof.ts"
import type { ActiveProfile } from "../../src/projects/profile-store.ts"
import { TaskRepository } from "../../src/storage.ts"

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

/** A committed repository holding `files`, its task database and audit history. */
export function project(files: Record<string, string>) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lazers-test-quality-")))
  const root = join(base, "project")
  mkdirSync(root)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  git(root, "init", "-q")
  git(root, "add", ".")
  git(root, "-c", "user.name=t", "-c", "user.email=t@e.invalid", "commit", "-q", "-m", "base")
  const data = join(base, "data")
  mkdirSync(data)
  const repository = new TaskRepository(join(data, "tasks.sqlite"), root)
  return {
    base,
    root,
    repository,
    history: new AuditHistory(repository),
    scratchDirectory: join(data, "test-quality"),
    dispose() {
      repository.close()
      rmSync(base, { recursive: true, force: true })
    },
  }
}

/**
 * Stands in for the native worktree API the plugin passes (`runtime.host.worktree`): a detached
 * worktree under `<root>.worktrees`, removed without force. It records what it created.
 */
export function worktrees(root: string, base = root): ProofWorkspace & { created: string[] } {
  const created: string[] = []
  return {
    created,
    async create({ base: commit, name }) {
      const directory = join(`${root}.worktrees`, name)
      mkdirSync(dirname(directory), { recursive: true })
      git(base, "worktree", "add", "-q", "--detach", directory, commit)
      created.push(directory)
      return directory
    },
    async remove(directory) {
      git(base, "worktree", "remove", directory)
      if (existsSync(directory)) throw new Error(`worktree still present: ${directory}`)
    },
  }
}

export function profile(command: string): ActiveProfile {
  return {
    revisionID: 1,
    revision: 1,
    projectKey: "fixture",
    activatedAt: 0,
    proofs: new Map(),
    profile: {
      toolchains: ["bun"],
      verify: [{ id: "tests", command }],
      fix: [],
      env: [],
      audit: "fallow",
      source: { include: ["**"], exclude: [] },
    },
  }
}

export const actor = { sessionID: "ses-test-quality", agent: "auditor" }

/** One stored section of a run, parsed. */
export function section(history: AuditHistory, runID: string, name: string) {
  return history.sections(runID).find((s) => s.analysis === name)
}
