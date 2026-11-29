// Temporary read-only probe for the liveness review (not product code). It uses a throwaway
// database under the OS temp directory and touches no project, workflow or session data.
// Question: does a native helper admission whose owning process died before a child session
// was bound ever release its delegated-agent slot after a restart?
import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TaskRepository } from "../../../src/storage.ts"
import { setProjectSetting } from "../../../src/projects/settings.ts"
import { DelegatedAgentCapacity } from "../../../src/runner/delegated-agent-capacity.ts"
import { RunnerStore } from "../../../src/runner/store.ts"

const roots: string[] = []
const repositories: TaskRepository[] = []
afterEach(() => {
  for (const repository of repositories.splice(0)) repository.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("probe: admitted native slot of a dead process with no bound child after restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-review-probe-"))
  roots.push(root)
  const projectDirectory = join(root, "project")
  mkdirSync(projectDirectory)
  const repository = new TaskRepository(join(root, "tasks.sqlite"), projectDirectory)
  repositories.push(repository)
  new RunnerStore(repository)
  const deadPID = 2_147_483_000
  const before = new DelegatedAgentCapacity(repository, "probe/project", undefined, () => deadPID)
  setProjectSetting(repository, await before.key(), "limit", 1)
  const requestID = await before.ensureNativeQueued({
    parentSessionID: "architect-session",
    toolCallID: "call-1",
    agent: "research",
    description: "helper",
  })
  await before.waitForNative(requestID, new AbortController().signal)
  expect((await before.settings()).active).toBe(1)

  // The service restarts: a new process owns the scheduler; the old process is gone and the
  // tool call never reached execute.after, so no child session was ever bound.
  const after = new DelegatedAgentCapacity(repository, "probe/project")
  const status = await after.settings()
  console.log("after restart:", JSON.stringify(status))
  expect(status.active).toBe(1)
  expect(status.reason).toBeNull()
  const queued = await after.ensureNativeQueued({
    parentSessionID: "architect-session",
    toolCallID: "call-2",
    agent: "research",
    description: "second helper",
  })
  const waiting = new AbortController()
  const timer = setTimeout(() => waiting.abort(), 1_000)
  let admitted = true
  try {
    await after.waitForNative(queued, waiting.signal)
  } catch {
    admitted = false
  }
  clearTimeout(timer)
  console.log("second request admitted within 1s:", admitted)
  expect(admitted).toBe(false)
})
