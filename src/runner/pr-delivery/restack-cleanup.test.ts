import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { TaskRepository } from "../../storage.ts"
import { installPrDelivery } from "./store.ts"
import { cleanRestackWorkspace } from "./restack.ts"
import type { RunnerHost } from "../host.ts"

test("restart retires an orphan verification checkout only after its process group and native activity settle", async () => {
  const root = await mkdtemp(join(tmpdir(), "lz-restack-recovery-"))
  const workspace = join(root, "review")
  const database = join(root, "db.sqlite")
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", "-C", root, ...args])
    if (p.exitCode) throw Error(p.stderr.toString())
    return p.stdout.toString().trim()
  }
  let repository = new TaskRepository(database, root)
  let child: ReturnType<typeof Bun.spawn> | undefined
  try {
    git("init", "-q")
    await writeFile(join(root, "input"), "test")
    git("add", "input")
    git("commit", "-qm", "test: create candidate")
    const candidate = git("rev-parse", "HEAD")
    git("worktree", "add", "--detach", workspace, candidate)
    child = Bun.spawn(["sleep", "60"], { cwd: workspace, detached: true })
    installPrDelivery(repository)
    repository.atomic((db) =>
      db
        .query(
          "INSERT INTO runner_pr_check_workspaces(project_directory,target_id,workspace,candidate,next_cleanup_at,check_pid) VALUES(?,?,?,?,0,?)",
        )
        .run(root, "target", workspace, candidate, child!.pid),
    )
    repository.close()
    repository = new TaskRepository(database, root)
    let settled = false,
      removed = 0
    const host = {
      worktrees: async () => [workspace],
      observeWorktreeActivity: async () => ({ state: settled ? "settled" : "busy" }),
      removeWorktree: async (path: string) => {
        git("worktree", "remove", path)
        removed++
      },
    } as unknown as RunnerHost
    const now = Date.now()
    await cleanRestackWorkspace(repository, host, now)
    expect(removed).toBe(0)
    child.kill()
    await child.exited
    await cleanRestackWorkspace(repository, host, now + 300000)
    expect(removed).toBe(0)
    settled = true
    await cleanRestackWorkspace(repository, host, now + 600000)
    expect(removed).toBe(1)
    expect(
      repository.read((db) => db.query("SELECT 1 FROM runner_pr_check_workspaces LIMIT 1").get()),
    ).toBeNull()
  } finally {
    if (child && child.exitCode === null) {
      child.kill()
      await child.exited
    }
    repository.close()
    await rm(root, { recursive: true, force: true })
  }
})
