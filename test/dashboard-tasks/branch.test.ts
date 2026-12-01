import { expect, test } from "bun:test"
import { join } from "node:path"
import { gitAsync } from "../../src/runner/artifacts.ts"
import { fixture, useRuntimeFixtureCleanup } from "../../src/runner/runtime.fixture.ts"
import { finishWorktreeBranch } from "../../src/runner/plan-workspace/worktree-branch.ts"

useRuntimeFixtureCleanup()

test("branch finalization reconciles its own committed switch and never adopts an existing ref", async () => {
  const f = fixture({ shared: true, startOnly: true, fallowReview: "off" })
  const directory = join(`${f.root}.worktrees`, crypto.randomUUID())
  const name = `lazers/task-${f.tasks[0]!.id}-${crypto.randomUUID()}`
  await f.host.worktree({ directory, base: f.base })
  try {
    await gitAsync(f.root, ["branch", name, f.base])
    await expect(finishWorktreeBranch(directory, f.base, name, () => true)).rejects.toThrow(
      "already exists",
    )
    expect(await gitAsync(directory, ["branch", "--show-current"])).toBe("")
    expect(await gitAsync(f.root, ["rev-parse", `refs/heads/${name}`])).toBe(f.base)
    await gitAsync(f.root, ["branch", "-d", name])
    await expect(finishWorktreeBranch(directory, f.base, name, () => false)).rejects.toThrow(
      "no longer owns",
    )
    expect(await gitAsync(directory, ["branch", "--show-current"])).toBe("")
    await finishWorktreeBranch(directory, f.base, name, () => true)
    // Readback after receipt loss needs no further mutation authority.
    await finishWorktreeBranch(directory, f.base, name, () => false)
    expect(await gitAsync(directory, ["branch", "--show-current"])).toBe(name)
    await expect(
      finishWorktreeBranch(directory, f.base, `${name}-invalid`, () => true),
    ).rejects.toThrow("Invalid")
  } finally {
    await f.host.removeWorktree(directory)
  }
})
