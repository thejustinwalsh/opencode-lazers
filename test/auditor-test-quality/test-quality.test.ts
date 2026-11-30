import { afterEach, expect, test } from "bun:test"
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fallowMutate } from "../../src/audit/wasm-analyzer.ts"
import { runTestQualityAudit } from "../../src/audit/test-quality/run.ts"
import { actor, git, profile, project, section, worktrees } from "./fixture.ts"

/**
 * Production wiring end to end: the bundled WebAssembly mutator on the analysis worker, the
 * runner's `runCheck` running the profile's real test command, audit history, and a worktree
 * created and removed through the same `ProofWorkspace` seam the plugin binds to the native API.
 */
const LIMIT = `export function qualifies(score: number): boolean {
  return score >= 10
}

export function label(score: number): string {
  if (score > 100) return "high"
  return "low"
}
`
const LIMIT_TEST = `import { expect, test } from "bun:test"
import { qualifies } from "../src/limit.ts"

test("ten qualifies", () => expect(qualifies(10)).toBe(true))
test("ten qualifies again", () => expect(qualifies(10)).toBe(true))
`
const COMMAND = "bun test --timeout 120000 ./test"

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
})
function fixture(files: Record<string, string>) {
  const f = project(files)
  disposers.push(f.dispose)
  return f
}

test("killed, survived and uncovered mutants, measured coverage and a kill matrix survive cleanup", async () => {
  const f = fixture({ "src/limit.ts": LIMIT, "test/limit.test.ts": LIMIT_TEST })
  // The owner's own uncommitted and untracked work must stay exactly as it is.
  writeFileSync(join(f.root, "notes.txt"), "user notes")
  writeFileSync(join(f.root, "src/limit.ts"), `${LIMIT}// owner edit\n`)
  const workspace = worktrees(f.root)
  const summary = await runTestQualityAudit(
    f.history,
    { requestID: "r1", workspace: f.root, files: ["src/limit.ts"] },
    actor,
    { workspace, profile: profile(COMMAND), scratchDirectory: f.scratchDirectory },
  )
  expect(summary.state).toBe("completed")
  expect(summary.analyses.map((a) => a.name).sort()).toEqual([
    "coverage",
    "killMatrix",
    "lifecycle",
    "mutation",
    "staticReach",
    "workspace",
  ])

  const mutation = section(f.history, summary.runID, "mutation")!.report as {
    summary: Record<string, number | string | null>
    killed: Array<{ path: string; line: number; tests: string[] }>
    survived: Array<{ path: string; line: number }>
    uncovered: Array<{ path: string; line: number; function: string }>
  }
  expect(mutation.summary.status).toBe("complete")
  expect(mutation.summary.killed).toBeGreaterThan(0)
  expect(mutation.summary.survived).toBeGreaterThan(0)
  expect(mutation.summary.uncovered).toBeGreaterThan(0)
  expect(mutation.survived.every((m) => m.line === 2)).toBe(true)
  expect(mutation.uncovered.every((m) => m.function === "label")).toBe(true)
  expect(mutation.killed[0]!.tests).toEqual(["ten qualifies", "ten qualifies again"])
  const total =
    Number(mutation.summary.killed) +
    Number(mutation.summary.survived) +
    Number(mutation.summary.uncovered)
  expect(mutation.summary.mutants).toBe(total)
  expect(mutation.summary.detectedRatio).toBeCloseTo(Number(mutation.summary.killed) / total)

  const coverage = section(f.history, summary.runID, "coverage")!.report as {
    summary: { status: string; reached: number }
  }
  expect(coverage.summary.status).toBe("measured")
  expect(coverage.summary.reached).toBe(
    Number(mutation.summary.killed) + Number(mutation.summary.survived),
  )
  const reach = section(f.history, summary.runID, "staticReach")!.report as {
    files: Array<{ path: string; tests: string[] }>
  }
  expect(reach.files).toEqual([{ path: "src/limit.ts", tests: ["test/limit.test.ts"] }])
  const matrix = section(f.history, summary.runID, "killMatrix")!.report as {
    summary: { redundancy: string }
    redundant: Array<{ test: string; subsumedBy: string }>
    weak: Array<{ line: number; staticTests: string[] }>
  }
  expect(matrix.summary.redundancy).toBe("candidates")
  expect(matrix.redundant).toEqual([
    expect.objectContaining({ test: "ten qualifies again", subsumedBy: "ten qualifies" }),
  ])
  expect(matrix.weak[0]).toMatchObject({ line: 2, staticTests: ["test/limit.test.ts"] })

  const lifecycle = section(f.history, summary.runID, "lifecycle")!.report as {
    summary: Record<string, unknown>
  }
  expect(lifecycle.summary).toMatchObject({
    created: true,
    restored: true,
    removed: true,
    trackedChangesAfterRestore: [],
  })
  expect(existsSync(workspace.created[0]!)).toBe(false)
  expect(existsSync(join(f.scratchDirectory, summary.runID))).toBe(false)
  expect(readFileSync(join(f.root, "notes.txt"), "utf8")).toBe("user notes")
  expect(readFileSync(join(f.root, "src/limit.ts"), "utf8")).toBe(`${LIMIT}// owner edit\n`)

  // Durable, paged reads after the worktree is gone.
  const survived = f.history.detail(summary.runID, { analysis: "mutation", limit: 1 })
  expect(survived.totalFindings).toBeGreaterThan(1)
  expect(survived.nextOffset).toBe(1)
  expect(survived.findings[0]!.path).toBe("src/limit.ts")
  // A replayed request returns the same run without running anything again.
  const replay = await runTestQualityAudit(
    f.history,
    { requestID: "r1", workspace: f.root, files: ["src/limit.ts"] },
    actor,
    { workspace, profile: profile(COMMAND), scratchDirectory: f.scratchDirectory },
  )
  expect(replay.runID).toBe(summary.runID)
  expect(workspace.created).toHaveLength(1)
})

test("a failing baseline stores no score and runs no mutant", async () => {
  const f = fixture({
    "src/limit.ts": LIMIT,
    "test/limit.test.ts": `${LIMIT_TEST}test("broken", () => expect(1).toBe(2))\n`,
  })
  let mutated = 0
  const workspace = worktrees(f.root)
  const summary = await runTestQualityAudit(
    f.history,
    { requestID: "r2", workspace: f.root, files: ["src/limit.ts"] },
    actor,
    {
      workspace,
      profile: profile(COMMAND),
      scratchDirectory: f.scratchDirectory,
      mutate: (...args) => {
        mutated++
        return fallowMutate(...args)
      },
    },
  )
  expect(summary.state).toBe("partial")
  expect(mutated).toBe(0)
  const mutation = section(f.history, summary.runID, "mutation")!
  expect(mutation.error).toContain("baseline failed")
  expect((mutation.report as { summary: { detectedRatio: unknown } }).summary.detectedRatio).toBe(
    null,
  )
  expect(section(f.history, summary.runID, "killMatrix")).toBeUndefined()
  expect(section(f.history, summary.runID, "coverage")).toBeUndefined()
  expect(existsSync(workspace.created[0]!)).toBe(false)
})

test("a cancel after instrumentation restores the sources and removes the worktree", async () => {
  const f = fixture({ "src/limit.ts": LIMIT, "test/limit.test.ts": LIMIT_TEST })
  const controller = new AbortController()
  const workspace = worktrees(f.root)
  let instrumentedRoot = ""
  const summary = await runTestQualityAudit(
    f.history,
    { requestID: "r3", workspace: f.root, files: ["src/limit.ts"] },
    actor,
    {
      workspace,
      profile: profile(COMMAND),
      scratchDirectory: f.scratchDirectory,
      mutate: async (scope, options) => {
        const files = await fallowMutate(scope, options)
        instrumentedRoot = scope.root
        controller.abort(new Error("operator cancelled"))
        return files
      },
    },
    controller.signal,
  )
  expect(instrumentedRoot).toBe(workspace.created[0]!)
  expect(summary.state).toBe("interrupted")
  expect(summary.error).toContain("cancelled")
  expect(section(f.history, summary.runID, "killMatrix")).toBeUndefined()
  const lifecycle = section(f.history, summary.runID, "lifecycle")!.report as {
    summary: Record<string, unknown>
  }
  expect(lifecycle.summary).toMatchObject({ restored: true, removed: true })
  expect(existsSync(instrumentedRoot)).toBe(false)
  expect(git(f.root, "worktree", "list").split("\n")).toHaveLength(1)
})

test("a mutant that never finishes is a timeout, not a kill", async () => {
  const f = fixture({
    "src/count.ts": `export function count(n: number): number {
  let i = 0
  while (i < n) {
    i++
  }
  return i
}
`,
    "test/count.test.ts": `import { expect, test } from "bun:test"
import { count } from "../src/count.ts"

test("counts", () => expect(count(3)).toBe(3))
`,
  })
  const summary = await runTestQualityAudit(
    f.history,
    {
      requestID: "r4",
      workspace: f.root,
      files: ["src/count.ts"],
      lines: { "src/count.ts": [[4, 4]] },
      operators: ["update-operator"],
    },
    actor,
    {
      workspace: worktrees(f.root),
      profile: profile(COMMAND),
      scratchDirectory: f.scratchDirectory,
    },
  )
  const mutation = section(f.history, summary.runID, "mutation")!.report as {
    summary: Record<string, unknown>
    timeout: Array<{ line: number; replacement: string }>
  }
  expect(mutation.summary).toMatchObject({ status: "complete", mutants: 1, timeout: 1, killed: 0 })
  expect(mutation.timeout[0]!.line).toBe(4)
  expect(readdirSync(`${f.root}.worktrees`)).toEqual([])
}, 120_000)
