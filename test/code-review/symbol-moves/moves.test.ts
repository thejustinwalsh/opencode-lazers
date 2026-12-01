import { afterEach, expect, test } from "bun:test"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  git,
  makeCodeReviewFixture,
  type CodeReviewFixture,
  type CodeReviewFixtureResources,
} from "../../../src/code-review/analysis/test-fixture.ts"
import { CodeReviewResolver } from "../../../src/code-review/comparisons/resolver.ts"
import { readCrossFileInputs } from "../../../src/code-review/symbols/cross-file-inputs.ts"
import {
  setupNativeConsumers,
  type NativeConsumerResources,
} from "../consumer-integration/native-consumers.ts"

const resources: CodeReviewFixtureResources = { roots: [], repositories: [] }
const consumerResources: NativeConsumerResources = { pools: [], streamServices: [] }

afterEach(async () => {
  for (const service of consumerResources.streamServices.splice(0)) service.dispose()
  for (const pool of consumerResources.pools.splice(0)) await pool.close()
  for (const repository of resources.repositories.splice(0)) repository.close()
  for (const root of resources.roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function updateAttempt(fixture: CodeReviewFixture, base: string, head: string): void {
  fixture.repository.atomic((db) => {
    db.query("UPDATE runner_attempts SET base_commit=?,artifact=? WHERE id=?").run(
      base,
      head,
      fixture.secondAttemptID,
    )
    db.query("UPDATE runner_nodes SET artifact=? WHERE plan_id=? AND task_id=?").run(
      head,
      fixture.planID,
      fixture.taskID,
    )
    db.query("UPDATE runner_plans SET artifact=? WHERE id=?").run(head, fixture.planID)
  })
}

function commitMoveComparison(
  fixture: CodeReviewFixture,
  baseFiles: Readonly<Record<string, string>>,
  headFiles: Readonly<Record<string, string>>,
): { base: string; head: string } {
  for (const [path, text] of Object.entries(baseFiles))
    writeFileSync(join(fixture.projectDirectory, path), text)
  git(fixture.projectDirectory, "add", "-A")
  git(fixture.projectDirectory, "commit", "-m", "move comparison base")
  const base = git(fixture.projectDirectory, "rev-parse", "HEAD")

  for (const path of Object.keys(baseFiles)) rmSync(join(fixture.projectDirectory, path))
  for (const [path, text] of Object.entries(headFiles))
    writeFileSync(join(fixture.projectDirectory, path), text)
  git(fixture.projectDirectory, "add", "-A")
  git(fixture.projectDirectory, "commit", "-m", "move comparison head")
  const head = git(fixture.projectDirectory, "rev-parse", "HEAD")
  updateAttempt(fixture, base, head)
  return { base, head }
}

async function registeredSections(
  fixture: CodeReviewFixture,
  signal: AbortSignal = new AbortController().signal,
) {
  const comparison = await fixture.resolver.resolve(
    {
      taskID: fixture.taskID,
      mode: "attempt",
      attemptID: fixture.secondAttemptID,
    } as never,
    new AbortController().signal,
  )
  const { transport } = setupNativeConsumers(fixture, consumerResources)
  if (!transport.sections) throw new Error("The registered section reader is unavailable")
  const readSections = transport.sections
  const sections = (path: string, previousPath?: string) =>
    readSections(
      {
        comparisonID: comparison.identity.comparisonID,
        path,
        ...(previousPath === undefined ? {} : { previousPath }),
      },
      null,
      signal,
    )
  return { comparison, sections }
}

test("cross-file inventory reads bounded facts from both pinned sides", async () => {
  const fixture = makeCodeReviewFixture(resources)
  commitMoveComparison(
    fixture,
    { "src/a.ts": "export function local() { return 1 }\n" },
    { "src/a.ts": "export function local() { return 2 }\n" },
  )
  const comparison = await fixture.resolver.resolve(
    {
      taskID: fixture.taskID,
      mode: "attempt",
      attemptID: fixture.secondAttemptID,
    } as never,
    new AbortController().signal,
  )

  const build = await readCrossFileInputs({
    resolver: fixture.resolver,
    comparisonID: comparison.identity.comparisonID,
    selectedBasePath: "src/a.ts",
    selectedHeadPath: "src/a.ts",
    selectedBaseSide: "base",
    selectedHeadSide: "head",
    signal: new AbortController().signal,
    indexSource: async (source) => ({
      indexID: source.side === "base" ? "a".repeat(64) : "b".repeat(64),
      state: "parsed",
      facts: [],
    }),
  })

  expect(build).toMatchObject({
    state: "ready",
    candidates: [
      {
        base: { path: "src/a.ts", facts: [] },
        head: { path: "src/a.ts", facts: [] },
      },
    ],
    indexIDs: ["a".repeat(64), "b".repeat(64)],
  })
})

test("registered sections expose unique cross-file moves with pinned paths and exact text equality", async () => {
  const fixture = makeCodeReviewFixture(resources)
  const carried = "export function carry() { return 1 }\n"
  const formatted = "export function style() { return 1 }\n"
  const changed = "export function changed() { return 1 }\n"
  const duplicate = "export function repeated() { return 1 }\n"
  const renamed = "export function before() { return 1 }\n"
  commitMoveComparison(
    fixture,
    {
      "src/old.mts": carried,
      "src/old-format.ts": formatted,
      "src/old-changed.ts": changed,
      "src/old-one.ts": duplicate,
      "src/old-two.ts": duplicate,
      "src/rename-before.ts": renamed,
    },
    {
      "src/new.ts": carried,
      "src/new-format.ts": "export function style() { /* moved */ return 1 }\n",
      "src/new-changed.ts": "export function changed() { return 2 }\n",
      "src/new-duplicate.ts": duplicate,
      "src/rename-after.ts": "export function after() { return 1 }\n",
    },
  )
  const { sections } = await registeredSections(fixture)

  const moved = await sections("src/new.ts")
  expect(moved.state).toBe("ready")
  expect(moved.sections).toContainEqual(
    expect.objectContaining({
      kind: "symbol",
      name: "carry",
      change: "moved",
      basePath: "src/old.mts",
      headPath: "src/new.ts",
      baseRange: expect.objectContaining({ startLine: 1, endLine: 1 }),
      headRange: expect.objectContaining({ startLine: 1, endLine: 1 }),
      identical: true,
      additions: 0,
      deletions: 0,
    }),
  )
  expect((await sections("src/old.mts")).sections).toEqual([])

  const formattedMove = (await sections("src/new-format.ts")).sections.find(
    (section) => section.kind === "symbol" && section.name === "style",
  )
  expect(formattedMove).toMatchObject({
    kind: "symbol",
    change: "moved",
    basePath: "src/old-format.ts",
    headPath: "src/new-format.ts",
    identical: false,
  })

  expect((await sections("src/new-changed.ts")).sections).toContainEqual(
    expect.objectContaining({ kind: "symbol", name: "changed", change: "new" }),
  )
  expect((await sections("src/old-changed.ts")).sections).toContainEqual(
    expect.objectContaining({ kind: "symbol", name: "changed", change: "removed" }),
  )

  expect((await sections("src/new-duplicate.ts")).sections).toContainEqual(
    expect.objectContaining({ kind: "symbol", name: "repeated", change: "new" }),
  )
  expect((await sections("src/old-one.ts")).sections).toContainEqual(
    expect.objectContaining({ kind: "symbol", name: "repeated", change: "removed" }),
  )
  expect((await sections("src/old-two.ts")).sections).toContainEqual(
    expect.objectContaining({ kind: "symbol", name: "repeated", change: "removed" }),
  )

  expect((await sections("src/rename-after.ts", "src/rename-before.ts")).sections).toContainEqual(
    expect.objectContaining({
      kind: "symbol",
      name: "after",
      change: "renamed",
      basePath: "src/rename-before.ts",
      headPath: "src/rename-after.ts",
    }),
  )
})

test("registered sections keep array elisions distinct across paths", async () => {
  const fixture = makeCodeReviewFixture(resources)
  commitMoveComparison(
    fixture,
    { "src/old-slots.ts": "export function slots() { return [1,,2] }\n" },
    { "src/new-slots.ts": "export function slots() { return [1,2] }\n" },
  )
  const { sections } = await registeredSections(fixture)
  const added = await sections("src/new-slots.ts")
  const removed = await sections("src/old-slots.ts")

  expect(added.sections).toContainEqual(
    expect.objectContaining({ kind: "symbol", name: "slots", change: "new" }),
  )
  expect(removed.sections).toContainEqual(
    expect.objectContaining({ kind: "symbol", name: "slots", change: "removed" }),
  )
  expect(
    [...added.sections, ...removed.sections].some(
      (section) => section.kind === "symbol" && section.change === "moved",
    ),
  ).toBe(false)
})

test("moving grouped bindings does not erase changes to their declaration modifiers", async () => {
  const fixture = makeCodeReviewFixture(resources)
  commitMoveComparison(
    fixture,
    {
      "src/origin.ts": "export const carry = 1, change = 2, before = 3\n",
    },
    {
      "src/target.ts": "export const carry = 1, after = 4\nlet change = 2, other = 5\n",
    },
  )
  const { sections } = await registeredSections(fixture)
  expect((await sections("src/target.ts")).sections).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "symbol", name: "carry", change: "moved" }),
      expect.objectContaining({ kind: "symbol", name: "change", change: "new" }),
    ]),
  )
  expect((await sections("src/origin.ts")).sections).toContainEqual(
    expect.objectContaining({ kind: "symbol", name: "change", change: "removed" }),
  )
})

test("optional trailing commas preserve formatting moves and local formatting sections", async () => {
  const fixture = makeCodeReviewFixture(resources)
  const base = "export function carry(x: number) { return [x] }\n"
  const formatted = "export function carry(x: number,) { return [x,] }\n"
  commitMoveComparison(
    fixture,
    {
      "src/old-carry.ts": base,
      "src/local.ts": base.replace("carry", "local"),
    },
    {
      "src/new-carry.ts": formatted,
      "src/local.ts": formatted.replace("carry", "local"),
    },
  )
  const { sections } = await registeredSections(fixture)

  expect((await sections("src/new-carry.ts")).sections).toContainEqual(
    expect.objectContaining({
      kind: "symbol",
      name: "carry",
      change: "moved",
      basePath: "src/old-carry.ts",
      headPath: "src/new-carry.ts",
      identical: false,
    }),
  )
  const localSections = await sections("src/local.ts")
  expect(localSections.sections).toContainEqual(
    expect.objectContaining({ kind: "symbol", name: "local", change: "format" }),
  )
  expect(
    localSections.sections.some(
      (section) =>
        section.kind === "symbol" &&
        section.name === "local" &&
        (section.change === "sig" || section.change === "body"),
    ),
  ).toBe(false)
})

test("unparseable cross-file inputs retain local sections and explicit mapped moves", async () => {
  const fixture = makeCodeReviewFixture(resources)
  const source = "export function carry() { return 1 }\n"
  const editedBase = "export function edited() { return 1 }\n"
  const editedHead = "export function edited() { return 2 }\n"
  commitMoveComparison(
    fixture,
    { "src/old.ts": source, "src/edited.ts": editedBase },
    {
      "src/new.ts": source,
      "src/broken.ts": "export function {",
      "src/edited.ts": editedHead,
    },
  )
  const { sections } = await registeredSections(fixture)
  const page = await sections("src/new.ts")
  expect(page).toMatchObject({ state: "fallback", sections: [], nextCursor: null })
  expect(await sections("src/broken.ts")).toMatchObject({
    state: "fallback",
    sections: [],
    nextCursor: null,
  })
  expect(await sections("src/edited.ts")).toMatchObject({
    state: "fallback",
    sections: [expect.objectContaining({ kind: "symbol", name: "edited", change: "body" })],
  })

  const mapped = await sections("src/new.ts", "src/old.ts")
  expect(mapped).toMatchObject({
    state: "ready",
    sections: [
      expect.objectContaining({
        kind: "symbol",
        name: "carry",
        change: "moved",
        basePath: "src/old.ts",
        headPath: "src/new.ts",
      }),
    ],
  })
})

test("bounded cross-file scans fall back when the changed-source inventory is incomplete", async () => {
  const fixture = makeCodeReviewFixture(resources)
  const baseFiles: Record<string, string> = {
    "src/old.ts": "export function carry() { return 1 }\n",
    "src/edited.ts": "export function edited() { return 1 }\n",
  }
  const headFiles: Record<string, string> = {
    "src/new.ts": "export function carry() { return 1 }\n",
    "src/edited.ts": "export function edited() { return 2 }\n",
  }
  for (let index = 0; index < 16; index++) {
    const path = `src/extra-${index}.ts`
    baseFiles[path] = `export function extra${index}() { return 0 }\n`
    headFiles[path] = `export function extra${index}() { return 1 }\n`
  }
  commitMoveComparison(fixture, baseFiles, headFiles)
  const { sections } = await registeredSections(fixture)
  expect(await sections("src/new.ts")).toMatchObject({
    state: "fallback",
    sections: [],
    nextCursor: null,
  })
  expect(await sections("src/edited.ts")).toMatchObject({
    state: "fallback",
    sections: [expect.objectContaining({ kind: "symbol", name: "edited", change: "body" })],
  })
})

test("cross-file symbol parsing settles on cancellation", async () => {
  const fixture = makeCodeReviewFixture(resources)
  const source = "export function carry() { return 1 }\n"
  commitMoveComparison(fixture, { "src/old.ts": source }, { "src/new.ts": source })
  const controller = new AbortController()
  const { sections, comparison } = await registeredSections(fixture, controller.signal)
  const readSource = CodeReviewResolver.prototype.structuralSourceText
  CodeReviewResolver.prototype.structuralSourceText = async function (identity, signal) {
    const text = await readSource.call(this, identity, signal)
    if (identity.path === "src/old.ts") controller.abort()
    return text
  }
  try {
    await expect(
      sections("src/new.ts").then((page) => {
        if (page.comparison.comparisonID !== comparison.identity.comparisonID)
          throw new Error("Unexpected comparison result")
        return page
      }),
    ).rejects.toMatchObject({ name: "AbortError" })
  } finally {
    CodeReviewResolver.prototype.structuralSourceText = readSource
  }
})
