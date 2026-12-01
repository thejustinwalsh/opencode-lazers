import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import {
  TEST_COMMENT_MAX_SOURCE_BYTES,
  TEST_COMMENT_MAX_SOURCE_LINES,
  TEST_COMMENT_TOOL,
  TEST_COMMENT_PROVIDER_VERSION,
  TestCommentSourceIdentitySchema,
  type PinnedBoundedReader,
  type TestCommentCoverageGap,
  type TestCommentReadResult,
  type TestCommentSourceIdentity,
} from "./contract.ts"
import { grammarForPath } from "../../symbols/manifest.ts"
import { parseSymbolSource } from "../../symbols/producer.ts"
import { lexTypeScript, type LexedSource } from "./lexer.ts"

export type PinnedTextSource = {
  identity: TestCommentSourceIdentity
  text: string
  sourceHash: string
}

export type ParsedPinnedSource = PinnedTextSource & {
  lexed: LexedSource
}

export type PinnedSourceResult =
  { status: "ready"; source: ParsedPinnedSource } | { status: "gap"; gap: TestCommentCoverageGap }

export type PinnedTextResult =
  { status: "ready"; source: PinnedTextSource } | { status: "gap"; gap: TestCommentCoverageGap }

const PARSER_SUPPORTED_GRAMMARS = new Set(["javascript", "typescript", "tsx"])

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

export function pinnedSourceKey(source: TestCommentSourceIdentity): string {
  return [
    source.version,
    source.projectID,
    source.taskID,
    source.planID ?? "-",
    source.attemptID ?? "-",
    source.comparisonID,
    source.mode,
    source.side,
    source.path,
    source.revision,
  ].join("\n")
}

function sameSource(left: TestCommentSourceIdentity, right: TestCommentSourceIdentity): boolean {
  return (
    left.projectID === right.projectID &&
    left.taskID === right.taskID &&
    left.planID === right.planID &&
    left.attemptID === right.attemptID &&
    left.comparisonID === right.comparisonID &&
    left.mode === right.mode &&
    left.side === right.side &&
    left.path === right.path &&
    left.revision === right.revision
  )
}

function expectedGap(
  source: TestCommentSourceIdentity,
  reason: TestCommentCoverageGap["reason"],
): TestCommentCoverageGap {
  return { side: source.side, path: source.path, reason }
}

function isReadResult(value: unknown): value is TestCommentReadResult {
  if (!isObjectRecord(value)) return false
  return (
    typeof value.text === "string" &&
    typeof value.complete === "boolean" &&
    hasReadSource(value.source) &&
    hasReadRange(value.range)
  )
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function hasReadSource(value: unknown): boolean {
  return isObjectRecord(value)
}

function hasReadRange(value: unknown): boolean {
  if (!isObjectRecord(value)) return false
  return typeof value.startLine === "number" && typeof value.endLine === "number"
}

function lineCount(source: string): number {
  return Math.max(1, source.split(/\r\n|\r|\n/).length)
}

function identityForRead(result: TestCommentReadResult): TestCommentSourceIdentity | undefined {
  const parsed = TestCommentSourceIdentitySchema.safeParse(result.source)
  return parsed.success ? parsed.data : undefined
}

export async function readPinnedText(
  source: TestCommentSourceIdentity,
  reader: PinnedBoundedReader,
  signal: AbortSignal,
): Promise<PinnedTextResult> {
  signal.throwIfAborted()
  let result: unknown
  try {
    result = await reader.read(
      {
        source,
        range: { startLine: 1, endLine: TEST_COMMENT_MAX_SOURCE_LINES },
        maxBytes: TEST_COMMENT_MAX_SOURCE_BYTES,
      },
      signal,
    )
  } catch {
    signal.throwIfAborted()
    return { status: "gap", gap: expectedGap(source, "reader-failed") }
  }
  signal.throwIfAborted()
  if (!isReadResult(result)) {
    return { status: "gap", gap: expectedGap(source, "reader-identity-mismatch") }
  }
  const returnedIdentity = identityForRead(result)
  if (!returnedIdentity || !sameSource(source, returnedIdentity)) {
    return { status: "gap", gap: expectedGap(source, "reader-identity-mismatch") }
  }
  if (
    result.range.startLine !== 1 ||
    result.range.endLine < 1 ||
    result.range.endLine > TEST_COMMENT_MAX_SOURCE_LINES ||
    result.range.endLine !== lineCount(result.text)
  ) {
    return { status: "gap", gap: expectedGap(source, "reader-range-invalid") }
  }
  if (
    Buffer.byteLength(result.text, "utf8") > TEST_COMMENT_MAX_SOURCE_BYTES ||
    result.range.endLine > TEST_COMMENT_MAX_SOURCE_LINES
  ) {
    return { status: "gap", gap: expectedGap(source, "source-limit-exceeded") }
  }
  if (!result.complete) {
    return { status: "gap", gap: expectedGap(source, "source-truncated") }
  }
  return {
    status: "ready",
    source: {
      identity: source,
      text: result.text,
      sourceHash: hash(result.text),
    },
  }
}

export async function parsePinnedSource(
  source: PinnedTextSource,
  signal: AbortSignal,
): Promise<PinnedSourceResult> {
  signal.throwIfAborted()
  const grammar = grammarForPath(source.identity.path)
  if (!grammar || !PARSER_SUPPORTED_GRAMMARS.has(grammar)) {
    return {
      status: "gap",
      gap: expectedGap(source.identity, "unsupported-language"),
    }
  }

  const parseID = hash(
    JSON.stringify({
      producer: TEST_COMMENT_TOOL,
      version: TEST_COMMENT_PROVIDER_VERSION,
      source: source.identity,
      sourceHash: source.sourceHash,
    }),
  )
  let parsed: Awaited<ReturnType<typeof parseSymbolSource>>
  try {
    parsed = await parseSymbolSource(source.identity.path, source.text, parseID, signal)
  } catch {
    signal.throwIfAborted()
    return {
      status: "gap",
      gap: expectedGap(source.identity, "parser-unavailable"),
    }
  }
  signal.throwIfAborted()
  if (parsed.state === "syntax-error")
    return {
      status: "gap",
      gap: expectedGap(source.identity, "syntax-error"),
    }
  if (parsed.state === "unavailable")
    return {
      status: "gap",
      gap: expectedGap(source.identity, "parser-unavailable"),
    }
  if (parsed.state !== "parsed")
    return {
      status: "gap",
      gap: expectedGap(source.identity, "unsupported-language"),
    }

  return {
    status: "ready",
    source: {
      ...source,
      lexed: lexTypeScript(source.text),
    },
  }
}
