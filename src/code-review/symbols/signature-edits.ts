import type { DiffRowSide, StructuralDiff } from "../structural/contract.ts"
import { compareStructural } from "../structural/worker-client.ts"
import type { CodeReviewRange, CodeReviewSection } from "./contract.ts"

type Signature = Extract<CodeReviewSection, { kind: "symbol" }>
type Edit = [number, number]

// Difftastic columns and Tree-sitter ranges are UTF-16. Public signatures omit
// control characters, so project offsets only while the safe text matches.
function marks(
  lines: string[],
  range: CodeReviewRange,
  signature: string,
  rows: Map<number, DiffRowSide>,
  oneSided: Set<number>,
): Edit[] {
  if (signature.includes("<redacted")) return []
  const edits: Edit[] = []
  let offset = 0
  for (let n = range.startLine; n <= range.endLine && offset < signature.length; n++) {
    const line = lines[n - 1]
    if (line === undefined) return []
    const from = n === range.startLine ? range.startCol : 0
    const clean = (end: number) => line.slice(from, end).replace(/\p{Cc}/gu, "")
    const sanitized = clean(line.length)
    const removed = line.length - from - sanitized.length
    const part = sanitized.slice(0, signature.length - offset)
    if (!signature.startsWith(part, offset)) return []
    const row = rows.get(n)
    if (row) {
      const tokens = row.tokens.length
        ? row.tokens
        : oneSided.has(n)
          ? [{ start: from, end: line.length }]
          : []
      for (const token of tokens) {
        if (token.end <= from) continue
        if (token.start >= from + part.length + removed) break
        const start = offset + clean(Math.max(from, token.start)).length
        const end = Math.min(signature.length, offset + clean(token.end).length)
        if (end <= start) continue
        const last = edits.at(-1)
        if (last && /^\s*$/.test(signature.slice(last[1], start))) last[1] = Math.max(last[1], end)
        else edits.push([start, end])
      }
    }
    offset += part.length
  }
  return offset === signature.length ? edits : []
}

function project(diff: StructuralDiff, side: "base" | "head", text: string, sections: Signature[]) {
  const lines = text.split("\n")
  const rows = new Map<number, DiffRowSide>()
  const oneSided = new Set<number>()
  for (const pair of diff.hunks.flat()) {
    const row = pair[side]
    if (!row) continue
    rows.set(row.line, row)
    if (!pair.base || !pair.head) oneSided.add(row.line)
  }
  for (const section of sections) {
    const evidence = side === "base" ? section.baseSymbol : section.headSymbol
    const range = side === "base" ? section.baseRange : section.headRange
    if (!range || !evidence?.signature) continue
    const edits = marks(lines, range, evidence.signature, rows, oneSided)
    if (edits.length) evidence.edits = edits
  }
}

/** One bounded comparison per file. Keep declaration facts if highlighting is unavailable. */
export async function highlightSignatures(
  page: CodeReviewSection[],
  sources: Map<string, { base: string; head: string }>,
  signal: AbortSignal,
) {
  const groups = new Map<string, Signature[]>()
  for (const s of page) {
    if (
      s.kind !== "symbol" ||
      !["sig", "renamed"].includes(s.change) ||
      !s.headPath ||
      s.headPath !== s.basePath ||
      s.baseSymbol?.signature === s.headSymbol?.signature
    )
      continue
    const group = groups.get(s.headPath) ?? []
    group.push(s)
    groups.set(s.headPath, group)
  }
  const deadline = performance.now() + 1500
  for (const [path, sections] of groups) {
    const pair = sources.get(path)
    if (!pair) continue
    const timeoutMs = Math.floor(deadline - performance.now())
    if (timeoutMs <= 0) break
    try {
      const diff = await compareStructural({ path, ...pair }, { signal, timeoutMs })
      if (diff.engine !== "difftastic" || diff.degraded) continue
      project(diff, "base", pair.base, sections)
      project(diff, "head", pair.head, sections)
    } catch {
      signal.throwIfAborted()
    }
  }
}
