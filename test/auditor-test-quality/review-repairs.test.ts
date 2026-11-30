import { afterEach, expect, test } from "bun:test"
import { existsSync, readFileSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { Effect, Fiber } from "effect"
import { registerProject, resetProjectAliasCache } from "../../src/project-key.ts"
import { parseProfile } from "../../src/projects/profile.ts"
import { activateRevision } from "../../src/projects/profile-store.ts"
import { runTestQualityAudit } from "../../src/audit/test-quality/run.ts"
import { runCheck } from "../../src/runner/artifacts.ts"
import { testQualityTool } from "../../src/audit/test-quality/tool.ts"
import { actor, git, profile, project, section, worktrees } from "./fixture.ts"

/** Independent-review regressions: execution evidence, line-range binding, tool cancellation. */
const LIMIT = `export function qualifies(score: number): boolean {
  return score >= 10
}

export function label(score: number): string {
  if (score > 100) return "high"
  return "low"
}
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
const run = (f: ReturnType<typeof fixture>, input: Record<string, unknown>) =>
  runTestQualityAudit(
    f.history,
    { requestID: crypto.randomUUID(), workspace: f.root, files: ["src/limit.ts"], ...input },
    actor,
    {
      workspace: worktrees(f.root),
      profile: profile(COMMAND),
      scratchDirectory: f.scratchDirectory,
    },
  )

test("tests of built output never execute the mutated source: no score and no weak tests", async () => {
  const f = fixture({
    "src/limit.ts": LIMIT,
    // A checked-in build of the same function; the tests import it, not src/limit.ts.
    "dist/limit.js": "export function qualifies(score) {\n  return score >= 10\n}\n",
    "test/limit.test.ts": `import { expect, test } from "bun:test"
import { qualifies } from "../dist/limit.js"

test("ten qualifies", () => expect(qualifies(10)).toBe(true))
`,
  })
  const summary = await run(f, {})
  const mutation = section(f.history, summary.runID, "mutation")!.report as {
    summary: Record<string, unknown>
    survived: unknown[]
  }
  const coverage = section(f.history, summary.runID, "coverage")!.report as {
    summary: { status: string }
  }
  const matrix = section(f.history, summary.runID, "killMatrix")!.report as {
    summary: Record<string, unknown>
    weak: unknown[]
  }
  expect(coverage.summary.status).toBe("unavailable")
  // The raw trial outcomes are kept: every trial passed.
  expect(mutation.survived.length).toBeGreaterThan(0)
  expect(mutation.summary.status).toBe("incomplete")
  expect(mutation.summary.detectedRatio).toBeNull()
  expect(matrix.summary.status).toBe("incomplete")
  expect(matrix.weak).toEqual([])
})

test("line filters bind to the same canonical file and never widen to the whole file", async () => {
  const f = fixture({
    "src/limit.ts": LIMIT,
    "test/limit.test.ts": `import { expect, test } from "bun:test"
import { qualifies, label } from "../src/limit.ts"

test("ten", () => expect(qualifies(10)).toBe(true))
test("label", () => expect(label(1)).toBe("low"))
`,
  })
  for (const input of [
    { files: ["src/limit.ts"], lines: { "./src/limit.ts": [[2, 2]] } },
    { files: ["./src/limit.ts"], lines: { "src/limit.ts": [[2, 2]] } },
  ]) {
    const summary = await run(f, input)
    const mutation = section(f.history, summary.runID, "mutation")!.report as {
      summary: { mutants: number }
      killed: Array<{ path: string; line: number }>
      survived: Array<{ path: string; line: number }>
    }
    const lines = [...mutation.killed, ...mutation.survived].map((m) => m.line)
    expect(mutation.summary.mutants).toBeGreaterThan(0)
    expect(new Set(lines)).toEqual(new Set([2]))
    expect(new Set([...mutation.killed, ...mutation.survived].map((m) => m.path))).toEqual(
      new Set(["src/limit.ts"]),
    )
  }
  // Reversed, unmatched and escaping requests are refused before any run is stored.
  await expect(run(f, { lines: { "src/limit.ts": [[3, 2]] } })).rejects.toThrow(/reversed/)
  await expect(run(f, { lines: { "src/other.ts": [[1, 1]] } })).rejects.toThrow(/not among/)
  await expect(run(f, { files: ["../limit.ts"] })).rejects.toThrow(/outside/)
  // A range past the end of the file is refused, not treated as the whole file.
  const beyond = await run(f, { lines: { "src/limit.ts": [[50, 60]] } })
  expect(beyond.state).toBe("interrupted")
  expect(beyond.error).toMatch(/past the end/)
  expect(section(f.history, beyond.runID, "mutation")).toBeUndefined()
  expect(section(f.history, beyond.runID, "lifecycle")).toBeDefined()
})

test("interrupting the registered tool waits for the test process, restore and removal", async () => {
  const f = fixture({
    "src/limit.ts": LIMIT,
    "test/limit.test.ts": `import { test } from "bun:test"
import { writeFileSync } from "node:fs"
import "../src/limit.ts"

test("long", async () => {
  writeFileSync(process.env.PID_FILE!, String(process.pid))
  await Bun.sleep(60_000)
})
`,
  })
  const pidFile = join(f.base, "pid")
  process.env.PID_FILE = pidFile
  disposers.push(() => {
    delete process.env.PID_FILE
    resetProjectAliasCache()
  })
  const { key } = await registerProject(f.repository, { directory: f.root, opencodeProjectID: "p" })
  const parsed = parseProfile({
    toolchains: ["bun"],
    verify: [{ id: "tests", command: COMMAND }],
    audit: "fallow",
    source: { include: ["**"], exclude: [] },
  })
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues))
  activateRevision(f.repository, {
    projectKey: key,
    profile: parsed.profile,
    author: { kind: "owner" },
    reason: "t",
    proofs: [],
  })
  const workspace = worktrees(f.root)
  const tool = testQualityTool(
    {
      permission: { assert: () => Effect.void },
      location: { directory: f.root },
    } as never,
    f.history,
    f.repository,
    workspace,
  )
  const fiber = Effect.runFork(
    tool.execute({ files: ["src/limit.ts"], maxMutants: 40 }, {
      sessionID: actor.sessionID,
      agent: actor.agent,
      id: "call-interrupt",
    } as never) as Effect.Effect<unknown, unknown>,
  )
  for (let i = 0; i < 600 && !existsSync(pidFile); i++) await Bun.sleep(50)
  const pid = Number(readFileSync(pidFile, "utf8"))
  await Effect.runPromise(Fiber.interrupt(fiber))

  // When the interruption returns, the run is settled and nothing it started is left.
  const [run] = f.history.list({}).runs
  expect(run!.state).toBe("interrupted")
  const lifecycle = section(f.history, run!.runID, "lifecycle")!.report as {
    summary: Record<string, unknown>
  }
  expect(lifecycle.summary).toMatchObject({ restored: true, removed: true })
  expect(existsSync(workspace.created[0]!)).toBe(false)
  expect(() => process.kill(pid, 0)).toThrow()
  expect(section(f.history, run!.runID, "workspace")).toBeDefined()
}, 120_000)

test("a worktree that cannot be removed leaves the run durably incomplete", async () => {
  const f = fixture({
    "src/limit.ts": LIMIT,
    "test/limit.test.ts": `import { expect, test } from "bun:test"
import { qualifies } from "../src/limit.ts"

test("ten", () => expect(qualifies(10)).toBe(true))
`,
  })
  const native = worktrees(f.root)
  const summary = await runTestQualityAudit(
    f.history,
    { requestID: "stuck", workspace: f.root, files: ["src/limit.ts"] },
    actor,
    {
      workspace: {
        create: native.create,
        remove: async () => {
          throw new Error("worktree is locked")
        },
      },
      profile: profile(COMMAND),
      scratchDirectory: f.scratchDirectory,
    },
  )
  disposers.push(() => void native.remove(native.created[0]!).catch(() => undefined))
  expect(summary.state).toBe("interrupted")
  expect(summary.error).toContain("cleanup incomplete")
  const lifecycle = section(f.history, summary.runID, "lifecycle")!.report as {
    summary: Record<string, unknown>
  }
  expect(lifecycle.summary).toMatchObject({
    restored: true,
    removed: false,
    removeFailure: "worktree is locked",
  })
  // The raw outcomes are kept, but no ratio or completeness is claimed over a stuck worktree.
  const mutation = section(f.history, summary.runID, "mutation")!.report as {
    summary: Record<string, unknown>
    killed: unknown[]
  }
  expect(mutation.killed.length).toBeGreaterThan(0)
  expect(mutation.summary).toMatchObject({ status: "incomplete", detectedRatio: null })
  expect(String(mutation.summary.cleanup)).toContain("removed false")
  const matrix = section(f.history, summary.runID, "killMatrix")!.report as {
    summary: Record<string, unknown>
  }
  expect(matrix.summary.status).toBe("incomplete")
  expect(String(matrix.summary.redundancy)).toContain("not-established")
  expect(
    (section(f.history, summary.runID, "workspace")!.report as { summary: { worktree: string } })
      .summary.worktree,
  ).toBe(native.created[0]!)
})

const TEN_TEST = `import { expect, test } from "bun:test"
import { qualifies } from "../src/limit.ts"

test("ten", () => expect(qualifies(10)).toBe(true))
`

test("a trial whose processes are not proven gone keeps its facts, stops and retains the worktree", async () => {
  const f = fixture({ "src/limit.ts": LIMIT, "test/limit.test.ts": TEN_TEST })
  const native = worktrees(f.root)
  disposers.unshift(() => {
    for (const directory of native.created) git(f.root, "worktree", "remove", "--force", directory)
  })
  let trialsRun = 0
  const summary = await runTestQualityAudit(
    f.history,
    { requestID: "uncertain", workspace: f.root, files: ["src/limit.ts"] },
    actor,
    {
      workspace: native,
      profile: profile(COMMAND),
      scratchDirectory: f.scratchDirectory,
      // The real check runs; its receipt is then given the cleanup outcome an OS failure reports
      // (a process group whose exit could not be observed), which no test can cause safely.
      runCheck: async (...args) => {
        const receipt = await runCheck(...args)
        if (!receipt.id.startsWith("trial-")) return receipt
        trialsRun++
        return {
          ...receipt,
          processCleanup: {
            state: "uncertain",
            capability: "process-group",
            rootPID: 424242,
            detail: "process group did not exit",
          },
          phases: [
            {
              command: "phase",
              exitCode: 0,
              timedOut: false,
              stdout: "",
              stderr: "",
              environmentIdentity: "e",
              processCleanup: { state: "uncertain", capability: "process-group", rootPID: 424243 },
            },
          ],
        }
      },
    },
  )
  // The first unsettled trial stops the rest.
  expect(trialsRun).toBe(1)
  expect(summary.state).toBe("interrupted")
  expect(summary.error).toContain("trial-0")
  const facts = section(f.history, summary.runID, "process:trial-0")!.report as {
    summary: Record<string, unknown>
  }
  expect(facts.summary).toMatchObject({
    id: "trial-0",
    settled: false,
    processCleanup: {
      state: "uncertain",
      capability: "process-group",
      rootPID: 424242,
      detail: "process group did not exit",
    },
    phases: [{ command: "phase", processCleanup: { rootPID: 424243 } }],
  })
  expect(facts.summary.startedAt).toEqual(expect.any(Number))
  // Nothing destructive ran under a possibly live writer: worktree, sources and receipts stay.
  const worktree = native.created[0]!
  expect(existsSync(worktree)).toBe(true)
  expect(readFileSync(join(worktree, "src/limit.ts"), "utf8")).toContain("__fallow_m_a")
  expect(existsSync(join(f.scratchDirectory, summary.runID, "trial-0.json"))).toBe(true)
  const lifecycle = section(f.history, summary.runID, "lifecycle")!.report as {
    summary: Record<string, unknown>
  }
  expect(lifecycle.summary).toMatchObject({
    restored: false,
    removed: false,
    retained: { commands: ["trial-0"], instrumented: ["src/limit.ts"] },
  })
  const mutation = section(f.history, summary.runID, "mutation")!.report as {
    summary: Record<string, unknown>
    incomplete: Array<{ reason: string }>
  }
  expect(mutation.summary).toMatchObject({ status: "incomplete", detectedRatio: null })
  expect(mutation.incomplete.length).toBeGreaterThan(1)
  expect(mutation.incomplete[0]!.reason).toContain("trial-0")
})

test("two names of one real file are refused before anything is instrumented", async () => {
  const f = fixture({ "src/limit.ts": LIMIT, "test/limit.test.ts": TEN_TEST })
  symlinkSync("limit.ts", join(f.root, "src/alias.ts"))
  git(f.root, "add", "src/alias.ts")
  git(f.root, "-c", "user.name=t", "-c", "user.email=t@e.invalid", "commit", "-q", "-m", "alias")
  let mutated = 0
  const summary = await runTestQualityAudit(
    f.history,
    { requestID: "alias", workspace: f.root, files: ["src/limit.ts", "src/alias.ts"] },
    actor,
    {
      workspace: worktrees(f.root),
      profile: profile(COMMAND),
      scratchDirectory: f.scratchDirectory,
      mutate: async () => {
        mutated++
        return []
      },
    },
  )
  expect(mutated).toBe(0)
  expect(summary.state).toBe("interrupted")
  expect(summary.error).toContain("same file")
  expect(section(f.history, summary.runID, "mutation")).toBeUndefined()
  expect(
    (section(f.history, summary.runID, "lifecycle")!.report as { summary: object }).summary,
  ).toMatchObject({ restored: true, removed: true })
})

test("a failed store of unsettled process facts still stops trials and retains everything", async () => {
  const f = fixture({ "src/limit.ts": LIMIT, "test/limit.test.ts": TEN_TEST })
  const native = worktrees(f.root)
  disposers.unshift(() => {
    for (const directory of native.created) git(f.root, "worktree", "remove", "--force", directory)
  })
  // Storage fails only for the process facts; every other section is stored normally.
  const section_ = f.history.section.bind(f.history)
  f.history.section = (runID, analysis, report, error) => {
    if (analysis.startsWith("process:")) throw new Error("disk full")
    return section_(runID, analysis, report, error)
  }
  let trialsRun = 0
  const summary = await runTestQualityAudit(
    f.history,
    { requestID: "store-fails", workspace: f.root, files: ["src/limit.ts"] },
    actor,
    {
      workspace: native,
      profile: profile(COMMAND),
      scratchDirectory: f.scratchDirectory,
      runCheck: async (...args) => {
        const receipt = await runCheck(...args)
        if (!receipt.id.startsWith("trial-")) return receipt
        trialsRun++
        return {
          ...receipt,
          processCleanup: { state: "uncertain", capability: "process-group", rootPID: 424242 },
        }
      },
    },
  )
  expect(trialsRun).toBe(1)
  expect(summary.state).toBe("interrupted")
  expect(summary.error).toContain("disk full")
  expect(section(f.history, summary.runID, "process:trial-0")).toBeUndefined()
  const worktree = native.created[0]!
  expect(existsSync(worktree)).toBe(true)
  expect(readFileSync(join(worktree, "src/limit.ts"), "utf8")).toContain("__fallow_m_a")
  expect(existsSync(join(f.scratchDirectory, summary.runID, "trial-0.json"))).toBe(true)
  expect(
    (section(f.history, summary.runID, "lifecycle")!.report as { summary: object }).summary,
  ).toMatchObject({ restored: false, removed: false, retained: { commands: ["trial-0"] } })
  const mutation = section(f.history, summary.runID, "mutation")!.report as {
    summary: Record<string, unknown>
  }
  expect(mutation.summary).toMatchObject({ status: "incomplete", detectedRatio: null })
})

test("a cancel that arrives after the last trial gives an interrupted run with no ratio", async () => {
  const f = fixture({
    "src/count.ts": "export function count(n: number): number {\n  return n + 1\n}\n",
    "test/count.test.ts": `import { expect, test } from "bun:test"
import { count } from "../src/count.ts"

test("counts", () => expect(count(1)).toBe(2))
`,
  })
  const controller = new AbortController()
  const native = worktrees(f.root)
  const summary = await runTestQualityAudit(
    f.history,
    {
      requestID: "late-cancel",
      workspace: f.root,
      files: ["src/count.ts"],
      operators: ["return-value"],
    },
    actor,
    {
      workspace: native,
      profile: profile(COMMAND),
      scratchDirectory: f.scratchDirectory,
      runCheck: async (...args) => {
        const receipt = await runCheck(...args)
        // The only mutant's trial has finished and been classified when the cancel arrives.
        if (receipt.id === "trial-0") controller.abort(new Error("late cancel"))
        return receipt
      },
    },
    controller.signal,
  )
  expect(summary.state).toBe("interrupted")
  const mutation = section(f.history, summary.runID, "mutation")!.report as {
    summary: Record<string, unknown>
    killed: unknown[]
  }
  expect(mutation.summary).toMatchObject({
    mutants: 1,
    killed: 1,
    status: "incomplete",
    detectedRatio: null,
  })
  expect(String(mutation.summary.interrupted)).toContain("late cancel")
  expect(mutation.killed).toHaveLength(1)
  const matrix = section(f.history, summary.runID, "killMatrix")!.report as {
    summary: { status: string }
  }
  expect(matrix.summary.status).toBe("incomplete")
  expect(existsSync(native.created[0]!)).toBe(false)
})
