import { Buffer } from "node:buffer"
import { grammarForPath } from "../../code-review/symbols/manifest.ts"
import {
  SYMBOL_WORKER_BATCH_LIMIT,
  type InternalSymbolFact,
} from "../../code-review/symbols/worker-protocol.ts"
import { runSymbolWorkerBatch } from "../../code-review/symbols/worker-client.ts"
import { MAX_SOURCE_BYTES } from "../source.ts"

type ParseResult = {
  indexID: string
  state: "parsed" | "syntax-error" | "no-grammar" | "unavailable"
  facts: InternalSymbolFact[]
}

/** Parse one bounded batch in the shared symbol-worker lifecycle; leave unsupported files explicit. */
export async function parseSelectedSources(
  sources: readonly { path: string; source: string; indexID: string }[],
  signal: AbortSignal,
): Promise<ParseResult[]> {
  signal.throwIfAborted()
  if (sources.length > SYMBOL_WORKER_BATCH_LIMIT)
    throw new RangeError("Symbol source batch exceeds capacity")
  const results = new Map<string, ParseResult>()
  const supported = sources.flatMap((source) => {
    const grammar = grammarForPath(source.path)
    if (!grammar) {
      results.set(source.indexID, { indexID: source.indexID, state: "no-grammar", facts: [] })
      return []
    }
    if (Buffer.byteLength(source.source, "utf8") > MAX_SOURCE_BYTES) {
      results.set(source.indexID, { indexID: source.indexID, state: "unavailable", facts: [] })
      return []
    }
    return [{ ...source, grammar }]
  })
  if (supported.length === 0) return sources.map((source) => results.get(source.indexID)!)

  try {
    const parsed = await runSymbolWorkerBatch(
      {
        kind: "batch",
        sources: supported.map(({ source, grammar, indexID }) => ({ source, grammar, indexID })),
      },
      signal,
    )
    signal.throwIfAborted()
    const expected = new Set(supported.map((source) => source.indexID))
    if (
      parsed.length !== expected.size ||
      parsed.some((item) => !expected.delete(item.indexID)) ||
      expected.size !== 0
    )
      throw new Error("Symbol worker returned mismatched source identities")
    for (const item of parsed) results.set(item.indexID, item)
  } catch {
    signal.throwIfAborted()
    for (const source of supported)
      results.set(source.indexID, { indexID: source.indexID, state: "unavailable", facts: [] })
  }
  return sources.map((source) => results.get(source.indexID)!)
}
