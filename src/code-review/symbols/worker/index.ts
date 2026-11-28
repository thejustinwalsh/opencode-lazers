import { parentPort } from "node:worker_threads"
import { Language, Parser } from "web-tree-sitter"
import { extractSymbols } from "../extractor.ts"
import { grammarWasmPath, runtimeWasmPath } from "../runtime-assets.ts"
import {
  type InternalSymbolFact,
  SymbolWorkerRequestSchema,
  SymbolWorkerResponseSchema,
  type SymbolWorkerRequest,
} from "../worker-protocol.ts"

export type SymbolWorkerResult = {
  state: "parsed" | "syntax-error"
  facts: InternalSymbolFact[]
}

if (!parentPort) throw new Error("Symbol parser requires an owned worker")

async function parseTree(parser: Parser, request: SymbolWorkerRequest) {
  const tree = parser.parse(request.source)
  try {
    if (!tree || tree.rootNode.hasError)
      return SymbolWorkerResponseSchema.parse({ ok: true, state: "syntax-error", facts: [] })

    const facts = extractSymbols(tree.rootNode, request.source, request.grammar, request.indexID)
    const encodedSize = Buffer.byteLength(JSON.stringify(facts), "utf8")
    if (encodedSize > 2_000_000) throw new Error("symbol output capacity exceeded")
    return SymbolWorkerResponseSchema.parse({ ok: true, state: "parsed", facts })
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

parentPort.once("message", (input: unknown) => {
  void (async () => {
    let response: ReturnType<typeof SymbolWorkerResponseSchema.parse>
    try {
      response = await parse(SymbolWorkerRequestSchema.parse(input))
    } catch {
      response = { ok: false }
    }
    parentPort!.postMessage(response)
    parentPort!.close()
  })()
})
