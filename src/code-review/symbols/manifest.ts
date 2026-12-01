export const SYMBOL_PARSER_VERSION = "web-tree-sitter@0.27.1"
export const SYMBOL_EXTRACTOR_VERSION = "declarations@1"
export const SYMBOL_CLASSIFIER_VERSION = "changed-sections@2"

export const SYMBOL_GRAMMARS = {
  typescript: {
    version: "tree-sitter-typescript@0.23.2",
    wasm: "tree-sitter-typescript.wasm",
  },
  tsx: {
    version: "tree-sitter-typescript@0.23.2",
    wasm: "tree-sitter-tsx.wasm",
  },
  javascript: {
    version: "tree-sitter-javascript@0.25.0",
    wasm: "tree-sitter-javascript.wasm",
  },
  rust: {
    version: "tree-sitter-rust@0.24.0",
    wasm: "tree-sitter-rust.wasm",
  },
  python: {
    version: "tree-sitter-python@0.25.0",
    wasm: "tree-sitter-python.wasm",
  },
} as const

export type SymbolGrammar = keyof typeof SYMBOL_GRAMMARS

export const SYMBOL_PRODUCER_VERSION = [
  "symbols-v1",
  SYMBOL_PARSER_VERSION,
  ...Object.entries(SYMBOL_GRAMMARS).map(([id, grammar]) => `${id}:${grammar.version}`),
  SYMBOL_EXTRACTOR_VERSION,
  SYMBOL_CLASSIFIER_VERSION,
].join(";")

const extensions: Readonly<Record<string, SymbolGrammar>> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  rs: "rust",
  py: "python",
  pyi: "python",
}

export function grammarForPath(path: string): SymbolGrammar | undefined {
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase()
  return extensions[extension]
}

export function grammarWasm(grammar: SymbolGrammar): string {
  return SYMBOL_GRAMMARS[grammar].wasm
}
