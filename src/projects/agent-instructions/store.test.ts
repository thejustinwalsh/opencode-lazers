import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TaskRepository } from "../../storage.ts"
import { projectSettings, setProjectSetting } from "../settings.ts"
import { readProjectAgentSupplement, writeProjectAgentSupplement } from "./store.ts"

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function repository() {
  const directory = mkdtempSync(join(tmpdir(), "lazers-agent-instructions-"))
  const repo = new TaskRepository(join(directory, "tasks.sqlite"), join(directory, "project"))
  cleanups.push(() => {
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return repo
}

test("supplements are project-and-agent scoped with compare-and-set revisions", () => {
  const repo = repository()
  setProjectSetting(repo, "project-a", "limit", 3)

  expect(readProjectAgentSupplement(repo, "project-a", "architect")).toEqual({
    revision: 0,
    instructions: null,
  })
  expect(
    writeProjectAgentSupplement(repo, {
      projectKey: "project-a",
      agentID: "architect",
      expectedRevision: 0,
      instructions: "Prefer short implementation plans.",
    }),
  ).toEqual({
    ok: true,
    supplement: { revision: 1, instructions: "Prefer short implementation plans." },
  })
  expect(
    writeProjectAgentSupplement(repo, {
      projectKey: "project-a",
      agentID: "architect",
      expectedRevision: 0,
      instructions: "Stale edit",
    }),
  ).toEqual({
    ok: false,
    current: { revision: 1, instructions: "Prefer short implementation plans." },
  })
  expect(readProjectAgentSupplement(repo, "project-a", "auditor")).toEqual({
    revision: 0,
    instructions: null,
  })
  expect(readProjectAgentSupplement(repo, "project-b", "architect")).toEqual({
    revision: 0,
    instructions: null,
  })

  expect(
    writeProjectAgentSupplement(repo, {
      projectKey: "project-a",
      agentID: "architect",
      expectedRevision: 1,
      instructions: "",
    }),
  ).toEqual({ ok: true, supplement: { revision: 2, instructions: null } })
  expect(readProjectAgentSupplement(repo, "project-a", "architect")).toEqual({
    revision: 2,
    instructions: null,
  })
  expect(projectSettings(repo, "project-a").limit).toBe(3)
})

test("unchanged saves keep their revision and invalid supplements are rejected", () => {
  const repo = repository()
  expect(
    writeProjectAgentSupplement(repo, {
      projectKey: "project-a",
      agentID: "lazers-implementor",
      expectedRevision: 0,
      instructions: "   ",
    }),
  ).toEqual({ ok: true, supplement: { revision: 0, instructions: null } })
  expect(() =>
    writeProjectAgentSupplement(repo, {
      projectKey: "project-a",
      agentID: "architect",
      expectedRevision: -1,
      instructions: "invalid revision",
    }),
  ).toThrow()
})

test("supplements preserve native agent IDs and text without invented size limits", () => {
  const repo = repository()
  const agentID = `native/${"a".repeat(129)}-☃`
  const instructions = "x".repeat(20_001)
  expect(
    writeProjectAgentSupplement(repo, {
      projectKey: "project-a",
      agentID,
      expectedRevision: 0,
      instructions,
    }),
  ).toEqual({ ok: true, supplement: { revision: 1, instructions } })
  expect(readProjectAgentSupplement(repo, "project-a", agentID)).toEqual({
    revision: 1,
    instructions,
  })
})
