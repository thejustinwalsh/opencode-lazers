import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { z } from "zod"
import { SYMBOL_PRODUCER_VERSION } from "../../code-review/symbols/manifest.ts"
import { grammarForPath } from "../../code-review/symbols/manifest.ts"
import { fingerprint } from "../../identity.ts"
import {
  SourceSearchRangeSchema,
  type SourceIdentity,
  type SourceSearchHit,
  type SourceSearchRange,
} from "./contract.ts"
import { compareSearchResults } from "./ranking.ts"

export type Principal = { sessionID: string; agent: string; signal?: AbortSignal }
export type Permission = (path: string, principal: Principal, workspace: string) => Promise<boolean>
export type ParseState = "parsed" | "syntax-error" | "no-grammar" | "unavailable"
export type SearchCandidate = SourceSearchHit & { path: string; qualifiedName: string }
export type FileWork = {
  path: string
  source: string
  contentHash: string
  factID: string
}

export const DEFAULT_LIMIT = 8
export const MAX_FILES = 2_000
export const MAX_TOTAL_SOURCE_BYTES = 32 * 1024 * 1024
export const MAX_SCANNED_SYMBOLS = 500_000
export const MAX_RANKED_CANDIDATES = 100
export const SEARCH_CONTEXT_CHARS = 8_192
export const EXPANSION_CONTEXT_CHARS = 32_000
export const FACT_PAGE = 100

export const HitReferenceSchema = z.strictObject({
  version: z.literal(1),
  workspaceID: z.string().regex(/^[0-9a-f]{64}$/),
  selectionID: z.string().regex(/^[0-9a-f]{64}$/),
  revision: z.string().max(64).nullable(),
  path: z.string().min(1).max(1024),
  sourceID: z.string().regex(/^[0-9a-f]{64}$/),
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  factID: z.string().regex(/^[0-9a-f]{64}$/),
  producerVersion: z.string().min(1).max(256),
  symbolID: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  range: SourceSearchRangeSchema,
  parseState: z.enum(["parsed", "syntax-error", "no-grammar", "unavailable"]),
})
export type HitReference = z.infer<typeof HitReferenceSchema>

export function currentRevision(root: string): Promise<string | null> {
  return (async () => {
    try {
      const process = Bun.spawn(["git", "rev-parse", "--verify", "HEAD"], {
        cwd: root,
        stdout: "pipe",
        stderr: "ignore",
      })
      const [status, output] = await Promise.all([
        process.exited,
        new Response(process.stdout).text(),
      ])
      const revision = output.trim()
      return status === 0 && /^[0-9a-f]{40,64}$/i.test(revision) ? revision : null
    } catch {
      return null
    }
  })()
}

export function contentHash(source: string): string {
  return createHash("sha256").update(source, "utf8").digest("hex")
}

export function fileFactID(hash: string, path: string): string {
  return fingerprint({
    contentHash: hash,
    producerVersion: SYMBOL_PRODUCER_VERSION,
    grammar: grammarForPath(path) ?? null,
  })
}

export function sourceIdentity(input: {
  workspaceID: string
  selectionID: string
  revision: string | null
  path: string
  hash: string
}): SourceIdentity {
  return {
    id: fingerprint({
      workspaceID: input.workspaceID,
      selectionID: input.selectionID,
      revision: input.revision,
      path: input.path,
      contentHash: input.hash,
      producerVersion: SYMBOL_PRODUCER_VERSION,
    }),
    path: input.path,
    revision: input.revision,
    contentHash: input.hash,
  }
}

export function encodeHit(reference: HitReference): string {
  const body = Buffer.from(JSON.stringify(reference)).toString("base64url")
  return `${body}.${fingerprint(reference)}`
}

export function decodeHit(id: string): HitReference | undefined {
  if (!/^[A-Za-z0-9_-]{1,8000}\.[0-9a-f]{64}$/.test(id)) return undefined
  const separator = id.lastIndexOf(".")
  try {
    const reference = HitReferenceSchema.parse(
      JSON.parse(Buffer.from(id.slice(0, separator), "base64url").toString("utf8")),
    )
    return encodeHit(reference) === id ? reference : undefined
  } catch {
    return undefined
  }
}

export function referenceFor(input: {
  workspaceID: string
  selectionID: string
  revision: string | null
  path: string
  sourceID: string
  contentHash: string
  factID: string
  symbolID: string | null
  range: SourceSearchRange
  parseState: ParseState
}): HitReference {
  return HitReferenceSchema.parse({
    version: 1,
    workspaceID: input.workspaceID,
    selectionID: input.selectionID,
    revision: input.revision,
    path: input.path,
    sourceID: input.sourceID,
    contentHash: input.contentHash,
    factID: input.factID,
    producerVersion: SYMBOL_PRODUCER_VERSION,
    symbolID: input.symbolID,
    range: input.range,
    parseState: input.parseState,
  })
}

export function sourceLineRange(source: string, line: number): SourceSearchRange {
  const lines = source.split("\n")
  const index = Math.max(0, Math.min(lines.length - 1, line - 1))
  return {
    startLine: index + 1,
    startCol: 0,
    endLine: index + 1,
    endCol: lines[index]!.length,
  }
}

export function fullSourceRange(source: string): SourceSearchRange {
  const lines = source.split("\n")
  return {
    startLine: 1,
    startCol: 0,
    endLine: Math.max(1, lines.length),
    endCol: lines.at(-1)!.length,
  }
}

export function renderCode(
  source: string,
  range: SourceSearchRange,
  anchorLine: number,
  maxChars: number,
): { code: string; truncated: boolean } {
  const lines = source.split("\n")
  const low = Math.max(1, Math.min(range.startLine, lines.length))
  const high = Math.max(low, Math.min(range.endLine, lines.length))
  const selected = lines.slice(low - 1, high)
  let body = selected.join("\n")
  let code = `Lines ${low}-${high}\n${body}`
  if (code.length <= maxChars) return { code, truncated: false }

  const anchor = Math.max(low, Math.min(anchorLine, high))
  let start = Math.max(low, Math.min(anchor - 20, high))
  let end = Math.min(high, start + 40)
  start = Math.max(low, end - 40)
  body = lines.slice(start - 1, end).join("\n")
  code = `Lines ${start}-${end}\n${body}`
  while (code.length > maxChars && end > start) {
    end = Math.max(start, end - 1)
    body = lines.slice(start - 1, end).join("\n")
    code = `Lines ${start}-${end}\n${body}`
  }
  if (code.length > maxChars) {
    const prefix = `Lines ${start}-${end}\n`
    code = `${prefix}${body.slice(0, Math.max(0, maxChars - prefix.length))}`
  }
  return { code, truncated: true }
}

export class CandidateHeap {
  private readonly values: SearchCandidate[] = []
  total = 0

  add(candidate: SearchCandidate): void {
    this.total++
    if (this.values.length < MAX_RANKED_CANDIDATES) {
      this.values.push(candidate)
      this.up(this.values.length - 1)
      return
    }
    if (compareSearchResults(candidate, this.values[0]!) < 0) {
      this.values[0] = candidate
      this.down(0)
    }
  }

  sorted(): SearchCandidate[] {
    return [...this.values].sort(compareSearchResults)
  }

  private up(index: number): void {
    while (index > 0) {
      const parent = (index - 1) >>> 1
      if (compareSearchResults(this.values[index]!, this.values[parent]!) < 0) return
      ;[this.values[index], this.values[parent]] = [this.values[parent]!, this.values[index]!]
      index = parent
    }
  }

  private down(index: number): void {
    while (true) {
      const left = index * 2 + 1
      const right = left + 1
      let worse = index
      if (
        left < this.values.length &&
        compareSearchResults(this.values[worse]!, this.values[left]!) < 0
      )
        worse = left
      if (
        right < this.values.length &&
        compareSearchResults(this.values[worse]!, this.values[right]!) < 0
      )
        worse = right
      if (worse === index) return
      ;[this.values[index], this.values[worse]] = [this.values[worse]!, this.values[index]!]
      index = worse
    }
  }
}

export type SourceIndexMetrics = {
  filesRead: number
  bytesRead: number
  cacheHits: number
  parsedFiles: number
  indexedFactBytes: number
  indexingElapsedMs: number
  indexingCpuMs: number
  indexingRssBeforeBytes: number
  indexingRssAfterBytes: number
}
