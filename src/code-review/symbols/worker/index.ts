import { parentPort } from "node:worker_threads"
import { Language, Parser, type Node } from "web-tree-sitter"
import { extractSymbols } from "../extractor.ts"
import { grammarWasmPath, runtimeWasmPath } from "../runtime-assets.ts"
import {
  SymbolWorkerBatchRequestSchema,
  SymbolWorkerBatchResponseSchema,
  type InternalSymbolFact,
  type LexicalSpan,
  type SymbolWorkerBatchRequest,
  SymbolWorkerRequestSchema,
  SymbolWorkerResponseSchema,
  type SymbolWorkerRequest,
  CallerWorkerRequestSchema,
  CallerWorkerResponseSchema,
} from "../worker-protocol.ts"
import { buildCallerGraph } from "../../callers.ts"

export type SymbolWorkerResult = {
  state: "parsed" | "syntax-error"
  facts: InternalSymbolFact[]
  lexicalSpans?: LexicalSpan[]
  exportSyntaxIncomplete?: true
}

if (!parentPort) throw new Error("Symbol parser requires an owned worker")

const LEXICAL_KINDS = {
  comment: "comment",
  string: "string",
  template_string: "template",
  regex: "opaque",
  jsx_text: "opaque",
  hash_bang_line: "opaque",
} as const

function lexicalSpansFor(root: Node): LexicalSpan[] {
  return root
    .descendantsOfType(Object.keys(LEXICAL_KINDS))
    .map((node) => ({
      kind: LEXICAL_KINDS[node.type as keyof typeof LEXICAL_KINDS],
      start: node.startIndex,
      end: node.endIndex,
    }))
    .sort((left, right) => left.start - right.start || right.end - left.end)
}

async function parseTree(parser: Parser, request: SymbolWorkerRequest) {
  const tree = parser.parse(request.source)
  try {
    if (!tree || tree.rootNode.hasError)
      return SymbolWorkerResponseSchema.parse({ ok: true, state: "syntax-error", facts: [] })

    const root = tree.rootNode
    const payload = request.includeLexicalSpans
      ? { facts: [], lexicalSpans: lexicalSpansFor(root) }
      : extractSymbols(
          root,
          request.source,
          request.grammar,
          request.indexID,
          request.includeExportSyntax,
        )
    const encodedSize = Buffer.byteLength(JSON.stringify(payload), "utf8")
    if (encodedSize > 2_000_000) throw new Error("symbol output capacity exceeded")
    return SymbolWorkerResponseSchema.parse({ ok: true, state: "parsed", ...payload })
  } finally {
    tree?.delete()
  }
}

async function parse(request: SymbolWorkerRequest) {
  let parser: Parser | undefined
  try {
    await Parser.init({ locateFile: () => runtimeWasmPath() })
    const language = await Language.load(grammarWasmPath(request.grammar))
    parser = new Parser()
    parser.setLanguage(language)
    return await parseTree(parser, request)
  } catch {
    // Parser and grammar messages may include source fragments. Only a typed failure crosses IPC.
    return SymbolWorkerResponseSchema.parse({ ok: false })
  } finally {
    parser?.delete()
  }
}

async function parserFor(grammar: SymbolWorkerRequest["grammar"], parsers: Map<string, Parser>) {
  let parser = parsers.get(grammar)
  if (!parser) {
    const language = await Language.load(grammarWasmPath(grammar))
    parser = new Parser()
    parser.setLanguage(language)
    parsers.set(grammar, parser)
  }
  return parser
}

async function parseBatchSources(request: SymbolWorkerBatchRequest, parsers: Map<string, Parser>) {
  const results: {
    indexID: string
    state: "parsed" | "syntax-error"
    facts: InternalSymbolFact[]
  }[] = []
  for (const source of request.sources) {
    const parsed = await parseTree(await parserFor(source.grammar, parsers), source)
    if (!parsed.ok) throw new Error("Invalid symbol worker result")
    results.push({ indexID: source.indexID, state: parsed.state, facts: parsed.facts })
  }
  return results
}

async function parseBatch(request: SymbolWorkerBatchRequest) {
  const parsers = new Map<string, Parser>()
  try {
    await Parser.init({ locateFile: () => runtimeWasmPath() })
    const results = await parseBatchSources(request, parsers)
    if (Buffer.byteLength(JSON.stringify(results), "utf8") > 8_000_000)
      throw new Error("symbol batch output capacity exceeded")
    return SymbolWorkerBatchResponseSchema.parse({ ok: true, kind: "batch", results })
  } catch {
    // Parser and grammar messages may include source fragments. Only a typed failure crosses IPC.
    return SymbolWorkerBatchResponseSchema.parse({ ok: false, kind: "batch" })
  } finally {
    for (const parser of parsers.values()) parser.delete()
  }
}

async function respondToBatch(input: unknown): Promise<void> {
  let response: ReturnType<typeof SymbolWorkerBatchResponseSchema.parse>
  try {
    response = await parseBatch(SymbolWorkerBatchRequestSchema.parse(input))
  } catch {
    response = { ok: false, kind: "batch" }
  }
  parentPort!.postMessage(response)
  parentPort!.close()
}

async function respondToCallers(input: unknown): Promise<void> {
  let response: ReturnType<typeof CallerWorkerResponseSchema.parse>
  try {
    const request = CallerWorkerRequestSchema.parse(input)
    response = CallerWorkerResponseSchema.parse({
      ok: true,
      kind: "callers",
      graph: await buildCallerGraph(request),
    })
  } catch {
    response = { ok: false, kind: "callers" }
  }
  parentPort!.postMessage(response)
  parentPort!.close()
}

async function respondToSingle(input: unknown): Promise<void> {
  let response: ReturnType<typeof SymbolWorkerResponseSchema.parse>
  try {
    response = await parse(SymbolWorkerRequestSchema.parse(input))
  } catch {
    response = { ok: false }
  }
  parentPort!.postMessage(response)
  parentPort!.close()
}

async function handleMessage(input: unknown): Promise<void> {
  if (typeof input === "object" && input !== null && Reflect.get(input, "kind") === "batch")
    return await respondToBatch(input)
  if (typeof input === "object" && input !== null && Reflect.get(input, "kind") === "callers")
    return await respondToCallers(input)
  await respondToSingle(input)
}

parentPort.once("message", (input: unknown) => void handleMessage(input))
