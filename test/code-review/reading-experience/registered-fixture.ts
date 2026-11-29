import { createHash } from "node:crypto"
import { Effect } from "effect"
import { CodeReviewComparisonSchema } from "../../../src/code-review/contract.ts"
import type {
  CodeReviewComparison,
  CodeReviewFileKind,
  CodeReviewFileStatus,
  CodeReviewSide,
  CodeReviewSourceIdentity,
  CodeReviewStructuralResult,
} from "../../../src/code-review/contract.ts"
import { registerCodeReview } from "../../../src/code-review/comparisons/rpc.ts"
import type { ComparisonBlob, ComparisonFile } from "../../../src/code-review/comparisons/store.ts"
import {
  makeCodeReviewFixture,
  type CodeReviewFixtureResources,
} from "../../../src/code-review/analysis/test-fixture.ts"
import { structuralAnalysisSource } from "../../../src/code-review/ui/adapters/structural.ts"
import type { ReviewFile } from "../../../src/code-review/ui/model/files.ts"
import type { ReviewTransport } from "../../../src/code-review/ui/transport.ts"

const SESSION_ID = "ses-reading-experience"
const TOKEN = new TextEncoder().encode("image fixture")
const BASE_CODE = [
  "export function render(value: string) {",
  '  const stable = "unchanged"',
  "  const result = value.trim()",
  "  return `${stable}:${result}`",
  "}",
  "",
].join("\n")
const HEAD_CODE = BASE_CODE.replace("value.trim()", "value.trim().toLowerCase()")

type SourceContent = string | Uint8Array | null
type FixtureSourceSide = "base" | "head"
type FixtureFile = {
  path: string
  base: SourceContent
  head: SourceContent
  kind?: CodeReviewFileKind
  status?: CodeReviewFileStatus
}

const FILES: FixtureFile[] = [
  {
    path: "src/z-feature.ts",
    base: BASE_CODE,
    head: HEAD_CODE,
    kind: "text",
  },
  { path: "a/package.json", base: '{"version":"1"}\n', head: '{"version":"2"}\n' },
  {
    path: "tests/reader.test.ts",
    base: "test(() => {})\n",
    head: "test(() => {})\ntest(() => {})\n",
  },
  { path: "docs/readme.md", base: "Before.\n", head: "After.\n" },
  {
    path: "generated/api.generated.ts",
    base: "export const api = 1\n",
    head: "export const api = 2\n",
  },
  { path: "pnpm-lock.yaml", base: "lock: 1\n", head: "lock: 2\n" },
  { path: "assets/image.png", base: TOKEN, head: TOKEN, kind: "binary" },
  { path: "src/created.ts", base: null, head: "export const created = true\n" },
  { path: "src/deleted.ts", base: "export const removed = true\n", head: null },
  { path: "src/old-name.ts", base: "export const renamed = 1\n", head: null },
  { path: "src/new-name.ts", base: null, head: "export const renamed = 2\n" },
  {
    path: "src/conflict.ts",
    base: "export const conflict = 1\n",
    head: "export const conflict = 2\n",
    status: "conflicted",
  },
]

export async function createRegisteredReadingFixture(
  resources: CodeReviewFixtureResources,
  options: { additionalFiles?: number; unavailablePath?: string } = {},
) {
  const fixture = makeCodeReviewFixture(resources)
  const signal = new AbortController().signal
  const original = await fixture.resolver.resolve(
    { taskID: fixture.taskID, mode: "task" } as never,
    signal,
  )
  const additionalFiles = Array.from({ length: options.additionalFiles ?? 0 }, (_, index) => {
    const source = (revision: string) =>
      Array.from({ length: 72 }, (_, line) => {
        const value = line === 14 || line === 51 ? `"${revision}"` : line
        return `export const retained${index + 1}Line${line} = ${value}\n`
      }).join("")
    return {
      path: `src/retained-${String(index + 1).padStart(2, "0")}.ts`,
      base: source("before"),
      head: source("after"),
    }
  })
  const fixtureFiles = [
    ...FILES,
    ...additionalFiles,
    ...(options.unavailablePath
      ? [
          {
            path: options.unavailablePath,
            base: "export const unavailable = 1\n",
            head: "export const unavailable = 2\n",
          },
        ]
      : []),
  ]
  const comparison = CodeReviewComparisonSchema.parse({
    ...original,
    identity: {
      ...original.identity,
      comparisonID: "c".repeat(64),
      ...(options.unavailablePath ? { mode: "live" } : {}),
    },
    fileCount: fixtureFiles.length,
    changedCount: fixtureFiles.length,
    ...(options.unavailablePath ? { sides: ["head"] } : {}),
  })
  const { files, blobs } = inventory(fixtureFiles)
  fixture.resolver.store.persist(comparison, files, blobs)
  const call = registerStructuralRPC(fixture)
  const observed = {
    inventoryPaths: [] as string[],
    sourcePaths: [] as string[],
    analysisPaths: [] as string[],
  }
  const transport = readingTransport(fixture, comparison, call, observed, options.unavailablePath)
  return { fixture, comparison, transport, call, observed }
}

function inventory(sourceFiles: readonly FixtureFile[]) {
  const entries = sourceFiles.flatMap((source) => inventoryEntries(source))
  const files = entries.map((entry) => entry.file)
  const blobs = new Map<string, ComparisonBlob>()
  for (const entry of entries) if (entry.blob) blobs.set(entry.blob.id, entry.blob)
  return { files, blobs: [...blobs.values()] }
}

function inventoryEntries(source: FixtureFile) {
  return (["base", "head"] as const).map((side) => inventoryEntry(source, side))
}

function inventoryEntry(source: FixtureFile, side: FixtureSourceSide) {
  const bytes = sourceBytes(source[side])
  const objectID = bytes ? objectIdentity(bytes) : null
  const file: ComparisonFile = {
    side,
    path: source.path,
    mode: objectID ? "100644" : null,
    objectID,
    size: sourceSize(bytes),
    kind: sourceKind(source, objectID),
    status: sourceStatus(source),
    changed: true,
    hunks: [],
    attributionTaskIDs: [],
  }
  return { file, blob: sourceBlob(bytes, objectID) }
}

function sourceBytes(content: SourceContent) {
  return content === null ? null : bytesOf(content)
}

function sourceSize(bytes: Uint8Array | null) {
  return bytes?.byteLength ?? null
}

function sourceKind(source: FixtureFile, objectID: string | null) {
  return objectID ? (source.kind ?? "text") : "absent"
}

function sourceStatus(source: FixtureFile): CodeReviewFileStatus {
  if (source.status) return source.status
  if (source.base === null) return "added"
  return source.head === null ? "deleted" : "modified"
}

function sourceBlob(bytes: Uint8Array | null, objectID: string | null) {
  return bytes && objectID ? { id: objectID, content: bytes } : undefined
}

function bytesOf(content: Exclude<SourceContent, null>) {
  return typeof content === "string" ? new TextEncoder().encode(content) : content
}

function objectIdentity(bytes: Uint8Array) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}

type RpcHandler = (input: unknown) => unknown
type RegisteredCall = (method: string, input: unknown, signal?: AbortSignal) => Promise<unknown>

function registerStructuralRPC(fixture: ReturnType<typeof makeCodeReviewFixture>): RegisteredCall {
  const handlers: Record<string, RpcHandler> = {}
  const context = {
    rpc: {
      register: (_definition: unknown, methods: object) => {
        Object.assign(handlers, methods)
        return Effect.succeed({})
      },
    },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({ id: sessionID, projectID: "project", agent: "lazers-architect" }),
    },
    permission: { assert: () => Effect.void },
  }
  const ready = Effect.runPromise(
    Effect.scoped(
      registerCodeReview(context as never, fixture.repository, fixture.runner, "project"),
    ),
  )
  return async (method, input, signal) => {
    await ready
    const handler = handlers[method]
    if (!handler) throw new Error(`Code review method ${method} was not registered`)
    return Effect.runPromise(handler(input) as Effect.Effect<unknown, never, never>, { signal })
  }
}

function readingTransport(
  fixture: ReturnType<typeof makeCodeReviewFixture>,
  comparison: CodeReviewComparison,
  call: RegisteredCall,
  observed: {
    inventoryPaths: string[]
    sourcePaths: string[]
    analysisPaths: string[]
  },
  unavailablePath?: string,
): ReviewTransport {
  const analysis = structuralAnalysisSource(async (input, signal) => {
    observed.analysisPaths.push(input.path)
    return (await call(
      "structural",
      { sessionID: SESSION_ID, ...input },
      signal,
    )) as CodeReviewStructuralResult
  })
  const inventoryRows = (
    comparisonID: string,
    side: CodeReviewSide,
  ): Array<Record<string, unknown>> =>
    fixture.repository.read((db) =>
      db
        .query<Record<string, unknown>, [string, string, string]>(
          `SELECT comparison_id,side,path,mode,object_id,size,kind,status,changed,hunks,attribution_task_ids
           FROM code_review_files
           WHERE project_directory=? AND comparison_id=? AND side=? AND changed=1
           ORDER BY path`,
        )
        .all(fixture.projectDirectory, comparisonID, side)
        .map((row) => ({
          ...row,
          hunks: JSON.parse(String(row.hunks)),
          attribution_task_ids: JSON.parse(String(row.attribution_task_ids)),
        })),
    )
  return {
    resolve: async () => comparison,
    history: async () => ({ taskID: comparison.identity.taskID, revisions: [], nextCursor: null }),
    task: async () => undefined,
    reviewed: async () => ({ taskID: comparison.identity.taskID, baselines: [], nextCursor: null }),
    markReviewed: async () => ({}) as never,
    async files(request, onPage, signal) {
      const rows = inventoryRows(request.comparisonID, request.side)
      for (let offset = 0; offset < rows.length; offset += 2) {
        signal.throwIfAborted()
        const page = rows.slice(offset, offset + 2)
        observed.inventoryPaths.push(...page.map((row) => String(row.path)))
        onPage(page)
        await Promise.resolve()
      }
    },
    async shape(source, signal) {
      observed.sourcePaths.push(source.path)
      return (await call("shape", { sessionID: SESSION_ID, source }, signal)) as never
    },
    async source(source, startLine, endLine, signal) {
      observed.sourcePaths.push(source.path)
      return (await call(
        "source",
        { sessionID: SESSION_ID, source, startLine, endLine },
        signal,
      )) as never
    },
    analysis,
    async fileAt(request, signal) {
      signal.throwIfAborted()
      if (request.path === unavailablePath)
        return { status: "unavailable", reason: "fixture withheld the pinned base" }
      const row = inventoryRows(request.comparisonID, request.side).find(
        (entry) => entry.path === request.path,
      )
      return row
        ? { status: "present", row: row as never }
        : { status: "unavailable", reason: "not found" }
    },
  }
}

export function pinnedPair(comparison: CodeReviewComparison, file: ReviewFile) {
  const identity = (
    source: ReviewFile["base"],
    path = file.path,
  ): CodeReviewSourceIdentity | null =>
    source
      ? {
          version: 1,
          projectID: comparison.identity.projectID,
          taskID: comparison.identity.taskID,
          planID: comparison.identity.planID,
          attemptID: comparison.identity.attemptID,
          comparisonID: comparison.identity.comparisonID,
          mode: comparison.identity.mode,
          side: source.side,
          path,
          revision: source.revision,
        }
      : null
  return { base: identity(file.base), head: identity(file.head) }
}
