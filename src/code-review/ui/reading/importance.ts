import type { ReviewFile } from "../model/files.ts"

export type ReadingImportance = {
  rank: number
  label: string
  rationale: string
  changedLines: number
}

const LOCKFILES = new Set([
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "composer.lock",
  "deno.lock",
  "gemfile.lock",
  "go.sum",
  "npm-shrinkwrap.json",
  "package-lock.json",
  "pipfile.lock",
  "pnpm-lock.yaml",
  "poetry.lock",
  "uv.lock",
  "yarn.lock",
])

const SOURCE_EXTENSIONS = new Set([
  ".c",
  ".cc",
  ".cpp",
  ".cs",
  ".css",
  ".dart",
  ".ex",
  ".exs",
  ".go",
  ".h",
  ".hpp",
  ".html",
  ".java",
  ".js",
  ".jsx",
  ".kt",
  ".mjs",
  ".php",
  ".py",
  ".rb",
  ".rs",
  ".scala",
  ".scss",
  ".swift",
  ".ts",
  ".tsx",
  ".vue",
])

const GENERATED_PATH =
  /(?:^|\/)(?:\.next|build|coverage|dist|generated|out|target|vendor)(?:\/|$)|(?:^|\/)__generated__(?:\/|$)|(?:\.generated|\.min)\.[^/]+$|\.map$/i
const TEST_PATH = /(?:^|\/)(?:__tests__?|tests?)(?:\/|$)|\.(?:test|spec)\.[^/]+$/i
const CONFIG_PATH =
  /(?:^|\/)\.github\/|(?:^|\/)(?:dockerfile|makefile|package\.json|tsconfig(?:\.[^/]+)?|vite\.config\.[^/]+|cargo\.toml|go\.mod|pyproject\.toml|\.editorconfig)$/i
const CONFIG_EXTENSION = /\.(?:ini|toml|ya?ml)$/i

type Priority = Pick<ReadingImportance, "rank" | "label" | "rationale">

function priorityFor(file: ReviewFile): Priority {
  return statusPriority(file) ?? pathPriority(file) ?? fallbackPriority(file)
}

function statusPriority(file: ReviewFile): Priority | undefined {
  if (file.status === "conflicted")
    return { rank: 0, label: "conflict", rationale: "Conflicted comparison needs review." }
  if (file.status === "unavailable")
    return { rank: 1, label: "unavailable", rationale: "A pinned source could not be verified." }
}

function pathPriority(file: ReviewFile): Priority | undefined {
  const path = file.path.toLowerCase()
  const name = path.slice(path.lastIndexOf("/") + 1)
  return (
    lockfilePriority(name) ??
    generatedPriority(path) ??
    binaryPriority(file) ??
    testPriority(path) ??
    configPriority(path) ??
    sourcePriority(name)
  )
}

function lockfilePriority(name: string): Priority | undefined {
  if (LOCKFILES.has(name))
    return {
      rank: 7,
      label: "lockfile",
      rationale: "Dependency lockfile content is listed after source and configuration changes.",
    }
}

function generatedPriority(path: string): Priority | undefined {
  if (GENERATED_PATH.test(path))
    return {
      rank: 6,
      label: "generated",
      rationale: "Generated or vendored output is listed after hand-maintained changes.",
    }
}

function binaryPriority(file: ReviewFile): Priority | undefined {
  if (file.base?.kind === "binary" || file.head?.kind === "binary")
    return {
      rank: 8,
      label: "binary",
      rationale: "Non-text content is listed after readable changes.",
    }
}

function testPriority(path: string): Priority | undefined {
  if (TEST_PATH.test(path))
    return {
      rank: 4,
      label: "test",
      rationale: "Test changes follow implementation and configuration changes.",
    }
}

function configPriority(path: string): Priority | undefined {
  if (CONFIG_PATH.test(path) || CONFIG_EXTENSION.test(path))
    return {
      rank: 3,
      label: "config",
      rationale: "Build and configuration changes are grouped ahead of general text.",
    }
}

function sourcePriority(name: string): Priority | undefined {
  if (SOURCE_EXTENSIONS.has(extensionOf(name)))
    return {
      rank: 2,
      label: "source",
      rationale: "Source-code changes are grouped near the top.",
    }
}

function fallbackPriority(file: ReviewFile): Priority {
  if (file.base?.kind !== "text" && file.head?.kind !== "text")
    return {
      rank: 8,
      label: "non-text",
      rationale: "Unsupported or non-text content is listed after readable changes.",
    }
  return {
    rank: 5,
    label: "text",
    rationale: "General text changes follow source, test, and configuration files.",
  }
}

function extensionOf(name: string) {
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(dot) : ""
}

function changedLineCount(file: ReviewFile) {
  return file.hunks.reduce(
    (total, hunk) =>
      total + span(hunk.baseStart, hunk.baseEnd) + span(hunk.headStart, hunk.headEnd),
    0,
  )
}

function span(start: number, end: number) {
  return start === 0 ? 0 : Math.max(0, end - start + 1)
}

/** Inventory-only importance and rationale; no source text or per-file analysis is read. */
export function readingImportance(file: ReviewFile): ReadingImportance {
  return { ...priorityFor(file), changedLines: changedLineCount(file) }
}

/** One deterministic order for the sidebar, Pierre items, nearby loads, and change traversal. */
export function orderReviewFiles(files: readonly ReviewFile[]): ReviewFile[] {
  return files
    .map((file) => ({ file, importance: readingImportance(file) }))
    .toSorted(
      (left, right) =>
        left.importance.rank - right.importance.rank ||
        right.importance.changedLines - left.importance.changedLines ||
        comparePath(left.file.path, right.file.path),
    )
    .map(({ file }) => file)
}

function comparePath(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0
}
