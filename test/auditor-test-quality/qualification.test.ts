import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AuditHistory } from "../../src/audit/history.ts"
import { runTestQualityAudit } from "../../src/audit/test-quality/run.ts"
import { TaskRepository } from "../../src/storage.ts"
import { actor, git, profile, section, worktrees } from "./fixture.ts"

/**
 * Qualification on an existing suite of this project, unchanged: `src/panel-error.ts` and its
 * own `src/panel-error.test.ts`, at this checkout's HEAD, in a disposable worktree.
 */
const repo = realpathSync(git(import.meta.dir, "rev-parse", "--show-toplevel"))
const cleanup: Array<() => void> = []
afterEach(() => {
  for (const step of cleanup.splice(0)) step()
})

test("the project's own panel-error suite yields classified mutants and a clean teardown", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lazers-qualify-")))
  const repository = new TaskRepository(join(base, "tasks.sqlite"), repo)
  cleanup.push(() => {
    repository.close()
    rmSync(base, { recursive: true, force: true })
  })
  const history = new AuditHistory(repository)
  const workspace = worktrees(join(base, "q"), repo)
  const before = git(repo, "status", "--porcelain")
  const summary = await runTestQualityAudit(
    history,
    { requestID: "qualify", workspace: repo, files: ["src/panel-error.ts"], maxMutants: 500 },
    actor,
    {
      workspace,
      profile: profile("bun test --timeout 120000 ./src/panel-error.test.ts"),
      scratchDirectory: join(base, "scratch"),
    },
  )
  expect(summary.state).toBe("completed")
  const mutation = section(history, summary.runID, "mutation")!.report as {
    summary: Record<string, number | string | null>
  }
  expect(mutation.summary.status).toBe("complete")
  expect(Number(mutation.summary.mutants)).toBeGreaterThan(10)
  expect(Number(mutation.summary.killed)).toBeGreaterThan(0)
  expect(typeof mutation.summary.detectedRatio).toBe("number")
  const matrix = section(history, summary.runID, "killMatrix")!.report as {
    summary: { unattributed: number }
  }
  expect(matrix.summary.unattributed).toBe(0)
  expect(
    (section(history, summary.runID, "lifecycle")!.report as { summary: object }).summary,
  ).toMatchObject({ restored: true, removed: true })
  expect(git(repo, "status", "--porcelain")).toBe(before)
  expect(git(repo, "worktree", "list")).not.toContain(workspace.created[0]!)
}, 120_000)
