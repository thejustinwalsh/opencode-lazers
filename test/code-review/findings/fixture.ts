import { renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import {
  git,
  makeCodeReviewFixture,
  type CodeReviewFixtureResources,
} from "../../../src/code-review/analysis/test-fixture.ts"
import type { CodeReviewComparison } from "../../../src/code-review/contract.ts"
import { registerCodeReview } from "../../../src/code-review/comparisons/rpc.ts"
import { registerReadReviewTool } from "../../../src/code-review/discussions/read-tool.ts"
import { FALLOW_CHECK_ID } from "../../../src/task.ts"
import {
  ReviewFindingsPageSchema,
  type ReviewFindingsSelection,
} from "../../../src/code-review/findings/contract.ts"

export const secretCanary = ["AKIA", "QYLPMN5H", "HHFPZAM2"].join("")
export const existingCopy = "src/copy-a.ts"
export const addedCopy = "src/copy-c.ts"
export const complexityFile = "src/shipping.ts"

export async function createShippedFindingFixture(
  resources: CodeReviewFixtureResources,
  options: {
    overflowChanged?: boolean
    wideInventory?: boolean
    moves?: boolean
    compactSurface?: boolean
    widePackageEntry?: boolean
  } = {},
) {
  const fixture = makeCodeReviewFixture(resources)
  const root = fixture.projectDirectory
  const put = (path: string, source: string) => writeFileSync(join(root, path), source)
  const clone = [
    "export function measure(values: number[]): number {",
    "  const scaled = values.map((item) => item * 2 + 1)",
    "  const selected = scaled.filter((item) => item >= 0)",
    ...Array.from(
      { length: 20 },
      (_, index) => `  const slot${index} = values[${index}] ?? ${index}`,
    ),
    "  return selected.reduce((sum, item) => sum + item, slot1 + slot9)",
    "}",
    "",
  ].join("\n")
  const prefix = "export function shipping(value: number) {\n"
  put(complexityFile, `${prefix}  return value\n}\n`)
  put(existingCopy, clone)
  put("src/copy-b.ts", clone)
  put("src/config.ts", "export const region = 'eu'\n")
  writeFileSync(join(root, "preview.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff]))
  put(
    "package.json",
    JSON.stringify({ name: "@fixture/review", exports: { ".": "./src/index.ts" } }),
  )
  put(
    "src/index.ts",
    [
      "export const legacy = 1",
      "export function stable(value: number): number { return value }",
      "",
    ].join("\n"),
  )
  put("src/index.test.ts", "test('stable export', () => { expect(true).toBe(true) })\n")
  put("src/shipping.test.ts", "test('shipping', () => { expect(shipping(1)).toBe(1) })\n")
  for (let index = 0; index < (options.wideInventory ? 1_030 : 55); index++)
    put(
      `src/unchanged-${String(index).padStart(2, "0")}.ts`,
      `export const value${index} = ${index}\n`,
    )
  put("src/z-late.ts", "export function shipping(value: number): number { return value }\n")
  if (options.compactSurface) {
    for (let index = 0; index < 1_030; index++)
      put(`src/a-doc-${String(index).padStart(4, "0")}.txt`, "unrelated\n")
    put("src/optional.ts", "export const optional = 1\n")
  }
  if (options.moves) {
    put(
      "src/moved.ts",
      "/** Shipping value number returns value. */\nexport function shipping(value: number): number { return value + 1 }\n",
    )
    put("src/moved.test.ts", "test('moved', () => { expect(shipping(2)).toBe(2) })\n")
    put("src/another.ts", "export const another = 12\n")
    put("src/another.test.ts", "test('another', () => { expect(another).toBe(12) })\n")
    put("src/ambiguous.ts", "export const ambiguous = 1\n")
    put("src/ambiguous.test.ts", "test('ambiguous', () => { expect(ambiguous).toBe(1) })\n")
    put("src/ambiguous.spec.ts", "test('other possibility', () => { expect(true).toBe(true) })\n")
  }
  const inlineMarker = "// gitleaks:allow\n"
  const unchanged = "const stable = 1\nconst alsoStable = 2\nconst stillStable = 3\n"
  put("src/inline.ts", `${inlineMarker}const obsolete = 0\n${unchanged}`)
  git(root, "add", ".")
  git(root, "commit", "-m", "findings baseline")
  const base = git(root, "rev-parse", "HEAD")
  if (options.moves) {
    renameSync(join(root, "src/moved.ts"), join(root, "src/relocated.ts"))
    renameSync(join(root, "src/moved.test.ts"), join(root, "src/relocated.test.ts"))
    renameSync(join(root, "src/another.ts"), join(root, "src/rebased-path.ts"))
    put("src/ambiguous.ts", "export const ambiguous = 2\n")
    put("src/ambiguous.test.ts", "test('ambiguous', () => { expect(ambiguous).toBe(2) })\n")
  }
  put(
    complexityFile,
    [
      "/** Shipping value number returns value. */",
      prefix.trimEnd(),
      ...Array.from(
        { length: 24 },
        (_, index) => `  if (value === ${index} && value > 0) value += ${index}`,
      ),
      "  return value",
      "}",
      "",
    ].join("\n"),
  )
  put(
    "src/index.ts",
    [
      "export const current = 1",
      "export function stable(value: string): string { return value }",
      ...(options.compactSurface
        ? ["export const PrivateDeclarationAlpha = 1; export const PrivateDeclarationBeta = 2;"]
        : []),
      "",
    ].join("\n"),
  )
  if (options.widePackageEntry) put("src/entry.ts", "export const capturedEntry = true\n")
  if (options.compactSurface || options.widePackageEntry)
    put(
      "package.json",
      JSON.stringify({
        name: "@fixture/review",
        exports: {
          ".": "./src/index.ts",
          ...(options.compactSurface
            ? {
                "./private-subpath-alpha": "./src/optional.ts",
                "./private-subpath-beta": "./src/optional.ts",
              }
            : {}),
          ...(options.widePackageEntry ? { "./captured-entry": "./src/entry.ts" } : {}),
        },
      }),
    )
  put("src/shipping.test.ts", "test('shipping', () => { expect(shipping(1)).toBeTruthy() })\n")
  put(
    "src/z-late.ts",
    "/** Shipping value number returns value. */\nexport function shipping(value: number): number { return value }\n",
  )
  put("src/index.test.ts", "test('stable export', () => { expect(true).toBe(true) })\n")
  put(addedCopy, clone)
  put("src/config.ts", `export const region = 'eu'\nexport const key = '${secretCanary}'\n`)
  put("src/inline.ts", `${inlineMarker}${unchanged}${inlineMarker}`)
  if (options.overflowChanged)
    for (let index = 0; index < 51; index++)
      put(
        `src/overflow-${String(index).padStart(2, "0")}.ts`,
        `export const added${index} = ${index}\n`,
      )
  git(root, "add", ".")
  git(root, "commit", "-m", "findings head")
  const head = git(root, "rev-parse", "HEAD")
  fixture.repository.atomic((db) =>
    db
      .query(
        `
    UPDATE runner_attempts SET base_commit=?, artifact=? WHERE id=?
  `,
      )
      .run(base, head, fixture.secondAttemptID),
  )

  const handlers: Record<string, (input: unknown) => Effect.Effect<unknown>> = {}
  let tool!: {
    execute(input: unknown, context: unknown): Effect.Effect<{ output: unknown; content: string }>
  }
  const ctx = {
    rpc: {
      register: (_definition: unknown, methods: object) => {
        Object.assign(handlers, methods)
        return Effect.succeed({})
      },
    },
    tool: {
      transform: (apply: (editor: unknown) => void) => {
        apply({
          add: (entry: typeof tool) => {
            tool = entry
          },
        })
        return Effect.void
      },
    },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({
          id: sessionID,
          projectID: sessionID === "ses-foreign" ? "another-project" : "project",
          agent: "architect",
        }),
    },
    permission: { assert: () => Effect.void },
  }
  await Effect.runPromise(
    Effect.scoped(registerCodeReview(ctx as never, fixture.repository, fixture.runner, "project")),
  )
  registerReadReviewTool(ctx as never, fixture.repository, fixture.runner, "project")
  const sessionID = "ses-findings"
  const call = (name: string, input: object, signal?: AbortSignal) =>
    Effect.runPromise(handlers[name]!({ sessionID, ...input }), { signal })
  const comparison = (await call("resolve", {
    taskID: fixture.taskID,
    mode: "attempt",
    attemptID: fixture.secondAttemptID,
  })) as CodeReviewComparison
  return {
    fixture,
    comparison,
    base,
    head,
    call,
    read: async (
      request: Omit<ReviewFindingsSelection, "comparisonID"> = {},
      signal?: AbortSignal,
    ) =>
      ReviewFindingsPageSchema.parse(
        await call(
          "findings",
          { comparisonID: comparison.identity.comparisonID, ...request },
          signal,
        ),
      ),
    architect: (request: ReviewFindingsSelection) =>
      Effect.runPromise(tool.execute(request, { sessionID, agent: "architect" })),
  }
}

export function recordFallow(
  fixture: ReturnType<typeof makeCodeReviewFixture>,
  input: { base: string; head: string; plan?: boolean; legacy?: boolean; line?: number },
) {
  const result = {
    status: "findings",
    package: {
      verdict: "warn",
      base: input.base,
      head: input.head.slice(0, 7),
      config: { source: "repo", classesNotChecked: [] },
      thresholds: { cyclomatic: 20, cognitive: 15 },
      summary: { errors: 0, warnings: 1, inherited: 0 },
      timings: { elapsedMs: 1 },
      findings: [
        {
          id: `raw:${secretCanary}`,
          rule: "code-duplication",
          class: "duplication",
          severity: "warn",
          attribution: "introduced",
          file: addedCopy,
          line: input.line ?? 2,
          message: `Fixture evidence ${secretCanary}`,
          relatedLocations: [{ file: existingCopy, line: 2 }],
          ...(input.plan
            ? { taskIDs: [fixture.taskID, "98220263-d87e-41d2-a4c0-dbba473c5745"] }
            : {}),
        },
      ],
    },
  }
  const kind = `${input.plan ? "graph-" : ""}verify:${input.legacy ? "lazers-fallow" : FALLOW_CHECK_ID}`
  const check = { artifact: input.head, id: FALLOW_CHECK_ID, timedOut: false, fallow: result }
  fixture.repository.atomic((db) =>
    db
      .query(
        `
    INSERT INTO runner_effects(id, plan_id, task_id, attempt_id, kind, state, payload, receipt, fence)
    VALUES (?, ?, ?, ?, ?, 'completed', ?, ?, 1)
  `,
      )
      .run(
        crypto.randomUUID(),
        fixture.planID,
        input.plan ? null : fixture.taskID,
        input.plan ? null : fixture.secondAttemptID,
        kind,
        JSON.stringify({ artifact: input.head }),
        JSON.stringify(input.legacy ? { result: { check } } : { check }),
      ),
  )
}
