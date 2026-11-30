import { expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { sourceFixture } from "./source.fixture.ts"
import { recordTaskAdvice } from "../../src/tasks/advice.ts"
import { git } from "../../src/runner/artifacts.ts"

test("registered initial/amended fetch reads only explicit canonical drafts and reports their real origin", async () => {
  const f = await sourceFixture(["design/draft.md:2"])
  try {
    mkdirSync(join(f.canonical, "design"))
    writeFileSync(join(f.canonical, "design/draft.md"), "first line\nROOT-DRAFT\nlast line\n")
    writeFileSync(join(f.canonical, "design/unrelated.md"), "UNRELATED-UNTRACKED")
    const first = await f.fetch()
    expect(first).toContain("[Lines 2-2]\nROOT-DRAFT")
    expect(first).toContain(`Origin workspace: ${f.canonical}`)
    expect(first).not.toContain("UNRELATED-UNTRACKED")
    expect(first).toContain("read context, not edit authorization")
    expect(f.reads).toContain(join(f.canonical, "design/draft.md"))
    expect(git(f.canonical, ["ls-files"])).toBe("")
    expect(existsSync(join(f.worker, "design/draft.md"))).toBe(false)
    expect(readFileSync(join(f.canonical, "design/draft.md"), "utf8")).toBe(
      "first line\nROOT-DRAFT\nlast line\n",
    )
    const original = f.repository.get(f.taskID)
    f.store.record(f.planID, f.taskID, "SCOPE_AMENDED", {
      additions: ["extra.ts"],
      writeScope: [...original!.proposal.writeScope, "extra.ts"],
    })
    writeFileSync(join(f.canonical, "design/late.md"), "LATE-ROOT-DRAFT")
    recordTaskAdvice(
      f.repository,
      {
        taskID: f.taskID,
        specRevision: 1,
        requestID: "late-source",
        expectedRevision: 0,
        findings: ["A late named draft is available."],
        implementationAdvice: ["Read the named draft from its reported origin."],
        references: [{ kind: "source", reference: "design/late.md" }],
      },
      { sessionID: "owner", agent: "architect" },
    )
    const amended = await f.fetch()
    expect(amended).toContain("LATE-ROOT-DRAFT")
    expect(amended).toContain("extra.ts")
    expect(amended).toContain("ROOT-DRAFT")
    expect(f.repository.get(f.taskID)).toEqual(original)
    // The worker's current copy wins even when canonical access would be denied.
    mkdirSync(join(f.worker, "design"))
    writeFileSync(join(f.worker, "design/draft.md"), "first\nWORKER-COPY\n")
    f.denied.add(join(f.canonical, "design/draft.md"))
    f.reads.length = 0
    const local = await f.fetch()
    expect(local).toContain("WORKER-COPY")
    expect(local).not.toContain("[Lines 2-2]\nROOT-DRAFT")
    expect(local).toContain(`Origin workspace: ${f.worker}`)
    expect(f.reads).not.toContain(join(f.canonical, "design/draft.md"))
  } finally {
    f.close()
  }
})

test("named source ranges retain valid repeated references and discard invalid ranges", async () => {
  const f = await sourceFixture([
    "draft.md",
    "draft.md:0",
    "draft.md:3-2",
    "draft.md:2-3",
    "draft.md:5",
  ])
  try {
    writeFileSync(
      join(f.canonical, "draft.md"),
      "OUTSIDE-FIRST\nIN-RANGE-TWO\nIN-RANGE-THREE\nOUTSIDE-FOUR\nIN-RANGE-FIVE\n",
    )
    const text = await f.fetch()
    expect(text).toContain("[Lines 2-3]\nIN-RANGE-TWO\nIN-RANGE-THREE")
    expect(text).toContain("[Lines 5-5]\nIN-RANGE-FIVE")
    expect(text).not.toContain("OUTSIDE-FIRST")
    expect(text).not.toContain("OUTSIDE-FOUR")
    expect(text).not.toContain("[Lines 0-")
    expect(text).not.toContain("[Lines 3-2]")
  } finally {
    f.close()
  }
})

test("denial and deletion are truthful; a worker deletion never resurrects canonical tracked source", async () => {
  const f = await sourceFixture(["draft.md", "deleted.md", "index-only.md"])
  try {
    writeFileSync(join(f.canonical, "draft.md"), "ROOT-PRIVATE")
    writeFileSync(join(f.canonical, "deleted.md"), "STALE-CANONICAL")
    writeFileSync(join(f.worker, "deleted.md"), "WORKER-TRACKED")
    git(f.worker, ["add", "deleted.md"])
    git(f.worker, ["commit", "-m", "test: establish source deletion baseline"])
    git(f.worker, ["rm", "deleted.md"])
    writeFileSync(join(f.canonical, "index-only.md"), "STALE-INDEX-CANONICAL")
    writeFileSync(join(f.worker, "index-only.md"), "INDEX-OWNED")
    git(f.worker, ["add", "index-only.md"])
    rmSync(join(f.worker, "index-only.md"))
    f.denied.add(join(f.canonical, "draft.md"))
    const denied = await f.fetch()
    expect(denied).not.toContain("ROOT-PRIVATE")
    expect(denied).not.toContain("STALE-CANONICAL")
    expect(denied).not.toContain("STALE-INDEX-CANONICAL")
    expect(denied).toContain(
      `Unavailable source: draft.md (origin workspace: ${f.canonical}; permission not granted)`,
    )
    expect(f.reads).not.toContain(join(f.canonical, "deleted.md"))
    expect(f.reads).not.toContain(join(f.canonical, "index-only.md"))
    f.denied.clear()
    rmSync(join(f.canonical, "draft.md"))
    const missing = await f.fetch()
    expect(missing).toContain(
      `Unavailable source: draft.md (origin workspace: ${f.canonical}; missing or excluded`,
    )
    expect(missing).not.toContain("ROOT-PRIVATE")
    writeFileSync(join(f.worker, "draft.md"), "DENIED-WORKER")
    writeFileSync(join(f.canonical, "draft.md"), "MUST-NOT-FALL-BACK")
    f.denied.add(join(f.worker, "draft.md"))
    f.reads.length = 0
    const localDenied = await f.fetch()
    expect(localDenied).not.toContain("DENIED-WORKER")
    expect(localDenied).not.toContain("MUST-NOT-FALL-BACK")
    expect(f.reads).not.toContain(join(f.canonical, "draft.md"))
    f.denied.clear()
    rmSync(join(f.worker, "draft.md"))
    f.denied.add("../canonical/draft.md")
    const relativeDenied = await f.fetch()
    expect(relativeDenied).not.toContain("MUST-NOT-FALL-BACK")
    expect(relativeDenied).toContain(
      `Unavailable source: draft.md (origin workspace: ${f.canonical}; permission not granted)`,
    )
  } finally {
    f.close()
  }
})

test("explicit fallback keeps symlink, confidential, binary, size and total-context bounds", async () => {
  const f = await sourceFixture([
    "linked.md",
    "ancestor/draft.md",
    "secrets.md",
    "binary.md",
    "large.md",
    "pipe.md",
    "budget.md",
  ])
  try {
    writeFileSync(join(f.canonical, "draft.md"), "CANONICAL-ONLY")
    symlinkSync(join(f.canonical, "draft.md"), join(f.canonical, "linked.md"))
    symlinkSync(join(f.canonical, "missing"), join(f.worker, "ancestor"))
    mkdirSync(join(f.canonical, "ancestor"))
    writeFileSync(join(f.canonical, "ancestor/draft.md"), "ANCESTOR-FALLBACK-FORBIDDEN")
    writeFileSync(join(f.canonical, "secrets.md"), "CONFIDENTIAL-BY-NAME")
    writeFileSync(join(f.canonical, "binary.md"), Buffer.from([0, 65]))
    writeFileSync(join(f.canonical, "large.md"), "TOO-LARGE".repeat(70_000))
    expect(Bun.spawnSync(["mkfifo", join(f.canonical, "pipe.md")]).exitCode).toBe(0)
    writeFileSync(join(f.canonical, "budget.md"), "context budget canary ".repeat(15_000))
    const text = await f.fetch()
    for (const forbidden of [
      "CANONICAL-ONLY",
      "ANCESTOR-FALLBACK-FORBIDDEN",
      "CONFIDENTIAL-BY-NAME",
      "TOO-LARGE",
      "context budget canary",
    ])
      expect(text).not.toContain(forbidden)
    expect(text).toContain(
      `Additional source path (context budget): budget.md (origin workspace: ${f.canonical})`,
    )
    expect(text).toContain("Unavailable source: linked.md")
    expect(text).toContain("Unavailable source: pipe.md")
    expect(f.reads).not.toContain(join(f.canonical, "ancestor/draft.md"))
    expect(f.reads.some((path) => path.endsWith("secrets.md"))).toBe(false)
  } finally {
    f.close()
  }
})

test("fallback excludes committed worker deletions and path fragments from absolute or remote references", async () => {
  const f = await sourceFixture([
    "retired.md",
    "/absolute/fragment.md",
    "https://elsewhere.example/remote.md",
    "../traversal.md",
    "live.md",
  ])
  try {
    writeFileSync(join(f.worker, "retired.md"), "WORKER-BASE")
    git(f.worker, ["add", "retired.md"])
    git(f.worker, ["commit", "-m", "test: record worker baseline"])
    const base = git(f.worker, ["rev-parse", "HEAD"])
    f.store.atomic((db) =>
      db.query("UPDATE runner_attempts SET base_commit=? WHERE plan_id=?").run(base, f.planID),
    )
    git(f.worker, ["rm", "retired.md"])
    git(f.worker, ["commit", "-m", "test: commit intentional worker deletion"])
    mkdirSync(join(f.canonical, "absolute"))
    for (const path of ["retired.md", "absolute/fragment.md", "remote.md", "traversal.md"])
      writeFileSync(join(f.canonical, path), "NOT-A-CANONICAL-REFERENCE")
    writeFileSync(join(f.canonical, "live.md"), "NAMED-CANONICAL-REFERENCE")
    const text = await f.fetch()
    expect(text).toContain("NAMED-CANONICAL-REFERENCE")
    expect(text).not.toContain("NOT-A-CANONICAL-REFERENCE")
    expect(text).toContain(`Unavailable source: retired.md (origin workspace: ${f.worker}`)
    expect(f.reads.filter((path) => path.startsWith(`${f.canonical}/`))).toEqual([
      join(f.canonical, "live.md"),
    ])
  } finally {
    f.close()
  }
})
