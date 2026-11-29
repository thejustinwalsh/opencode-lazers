import { afterEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TaskRepository } from "../storage.ts"
import { RunnerStore } from "./store.ts"

// Bun's test runner fails a test on an unhandled rejection, so these also guard that the
// activation's promise never rejects unobserved.
const directories: string[] = []
const repositories: TaskRepository[] = []

afterEach(() => {
  for (const repository of repositories.splice(0)) repository.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** Fails the transition-index check that runs once the runner schema is committed. */
class FailingIndexCheck extends TaskRepository {
  failIndexCheck = true
  override read<T>(run: (db: Database) => T): T {
    if (this.failIndexCheck && run.toString().includes("missingTransitionIndexes"))
      throw new Error("injected transition-index failure")
    return super.read(run)
  }
}

function repository() {
  const directory = mkdtempSync(join(tmpdir(), "lazers-transition-activation-"))
  directories.push(directory)
  const repository = new FailingIndexCheck(join(directory, "tasks.sqlite"), directory)
  repositories.push(repository)
  return repository
}

test("an immediate transition-index failure fails store construction", async () => {
  const repo = repository()
  expect(() => new RunnerStore(repo)).toThrow("injected transition-index failure")
  await Bun.sleep(10)
})

test("a post-commit transition-index failure fails the installation and its store's promise", async () => {
  const repo = repository()
  let store: RunnerStore | undefined
  expect(() =>
    repo.installationTransaction(() => {
      store = new RunnerStore(repo)
    }),
  ).toThrow("injected transition-index failure")
  await expect(store!.transitionIndexes).rejects.toThrow("injected transition-index failure")
  // The schema committed before the activation ran; a retry activates normally.
  repo.failIndexCheck = false
  await new RunnerStore(repo).transitionIndexes
})
