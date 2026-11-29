import { afterEach, expect, test } from "bun:test"
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { git } from "../../src/runner/artifacts.ts"
import { drive, fixture, useRuntimeFixtureCleanup } from "../../src/runner/runtime.fixture.ts"

const remove: string[] = []
useRuntimeFixtureCleanup()
afterEach(() => {
  for (const path of remove.splice(0)) rmSync(path, { recursive: true, force: true })
})

type Fixture = ReturnType<typeof fixture>

/** A user-owned feature worktree with one commit beyond the fixture baseline. */
function featureHome(f: Fixture, name: string): string {
  const home = join(`${f.root}.worktrees`, name)
  mkdirSync(dirname(home), { recursive: true })
  git(f.root, ["worktree", "add", "-b", `feature/${name}`, home, f.base])
  writeFileSync(join(home, `${name}.marker`), `${name}\n`)
  git(home, ["add", `${name}.marker`])
  git(home, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    name,
  ])
  return realpathSync(home)
}

async function submitFromHome(
  f: Fixture,
  home: string,
  tasks: Fixture["tasks"],
  requestID: string,
): Promise<string> {
  const owner = { ...f.sessions.get("owner")!, id: `owner-${requestID}`, directory: home }
  f.sessions.set(owner.id, owner)
  const { baseCommit: _base, ...input } = f.inputFor(tasks, { requestID, allowScopeOverlap: true })
  const receipt = await f.runtime.submitPlan(input, owner.id)
  if (!("planID" in receipt)) throw new Error("Plan submission did not return a plan")
  await f.runtime.command(
    { requestID: `run-${requestID}`, planID: receipt.planID, action: "run" },
    owner.id,
  )
  return receipt.planID
}

const narrow = (planID: string, taskID: string, scopeReplacement: string[], requestID: string) => ({
  requestID,
  planID,
  action: "amend-scope",
  taskID,
  scopeReplacement,
  reason: "Checkpoint: the remaining work stays in src/a.",
})

test("an isolated attempt recorded at an alias of its saved plan home cannot narrow", async () => {
  const f = fixture({ startOnly: true, delayed: true, independent: true })
  const home = featureHome(f, "narrow-home")
  const task = f.createTask("a", "src/a/x.txt", ["src/**"])
  const planID = await submitFromHome(f, home, [task], "home-plan")
  await drive(f.runtime, 3)
  const attempt = f.store.attempts(planID)[0]!
  // The isolated attempt runs in a native worktree, neither the canonical root nor the home.
  expect(f.store.planWorkspaceDirectory(planID)).toBe(home)
  expect([f.root, home]).not.toContain(realpathSync(attempt.workspace))

  const alias = `${home}-alias`
  symlinkSync(home, alias)
  remove.push(alias)
  const setWorkspace = (workspace: string) =>
    f.store.atomic((db) =>
      db.query("UPDATE runner_attempts SET workspace=? WHERE id=?").run(workspace, attempt.id),
    )
  setWorkspace(alias)
  await expect(
    f.runtime.command(narrow(planID, task.id, ["src/a/**"], "narrow-alias"), "owner-home-plan"),
  ).rejects.toThrow("shared checkout")
  expect(f.store.effectiveWriteScope(task.id)).toEqual(["src/**"])

  // The same isolated attempt in its own native worktree still narrows.
  setWorkspace(attempt.workspace)
  await expect(
    f.runtime.command(narrow(planID, task.id, ["src/a/**"], "narrow-native"), "owner-home-plan"),
  ).resolves.toMatchObject({ status: "scope-narrowed", writeScope: ["src/a/**"] })
  await f.runtime.stop()
})

/** What the Tasks projection stores for a task. */
const projected = (f: Fixture, taskID: string) =>
  f.repository.read((db) =>
    db
      .query<{ status: string; reason: string | null }, [string]>(
        "SELECT status,reason FROM task_schedule WHERE task_id=?",
      )
      .get(taskID),
  )

test("runtime and Tasks reservations and scope additions are local to one plan home", async () => {
  const f = fixture({ startOnly: true, delayed: true, independent: true })
  const homeA = featureHome(f, "additions-a")
  const homeB = featureHome(f, "additions-b")
  const a1 = f.createTask("a1", "src/a/one.txt", ["src/a/**"])
  const a2 = f.createTask("a2", "src/y/two.txt", ["src/y/**"])
  const a3 = f.createTask("a3", "src/a/three.txt", ["src/a/**"])
  const b1 = f.createTask("b1", "src/x/one.txt", ["src/x/**"])
  const b2 = f.createTask("b2", "src/a/one.txt", ["src/a/**"])
  const planA = await submitFromHome(f, homeA, [a1, a2, a3], "plan-a")
  const planB = await submitFromHome(f, homeB, [b1, b2], "plan-b")
  await drive(f.runtime, 3)
  const active = f.store.activeProjectAttempts().map((attempt) => attempt.task_id)
  // a3 overlaps a1 in the same home and waits; b2 holds the same path in another home and runs.
  expect(active.sort()).toEqual([a1.id, a2.id, b1.id, b2.id].sort())
  expect(projected(f, a3.id)?.reason ?? "").toContain("write scope")
  expect(projected(f, b2.id)?.reason ?? "").not.toContain("write scope")
  expect(f.store.planWorkspaceKey(planA)).not.toBe(f.store.planWorkspaceKey(planB))

  const amend = (requestID: string, path: string) =>
    f.runtime.command(
      {
        requestID,
        planID: planA,
        action: "amend-scope",
        taskID: a1.id,
        scopeAdditions: [path],
        reason: "Reviewed dependency.",
      },
      "owner-plan-a",
    )
  // Same home: the active sibling's reservation still refuses the overlapping addition.
  await expect(amend("same-home", "src/y/**")).rejects.toThrow(
    `conflicts with active task ${a2.id}`,
  )
  // Another home: plan B's identical path is an independent resource.
  await expect(amend("other-home", "src/x/**")).resolves.toMatchObject({
    status: "scope-amended",
    writeScope: ["src/a/**", "src/x/**"],
  })
  await f.runtime.stop()
})
