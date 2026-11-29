export const SYMBOLS_SERVER_ENTRIES = [
  ["src/code-review/symbols/index.ts", "code-review-symbols.js"],
  ["src/code-review/symbols/worker/index.ts", "code-review-symbols-worker.js"],
] as const

export const SYMBOLS_SERVER_ASSETS = [
  "web-tree-sitter.wasm",
  "tree-sitter-typescript.wasm",
  "tree-sitter-tsx.wasm",
  "tree-sitter-javascript.wasm",
  "tree-sitter-rust.wasm",
  "tree-sitter-python.wasm",
] as const

export const SYMBOLS_SERVER_ASSET_SOURCES = {
  "web-tree-sitter.wasm": "node_modules/web-tree-sitter/web-tree-sitter.wasm",
  "tree-sitter-typescript.wasm":
    "node_modules/@repomix/tree-sitter-wasms/out/tree-sitter-typescript.wasm",
  "tree-sitter-tsx.wasm": "node_modules/@repomix/tree-sitter-wasms/out/tree-sitter-tsx.wasm",
  "tree-sitter-javascript.wasm":
    "node_modules/@repomix/tree-sitter-wasms/out/tree-sitter-javascript.wasm",
  "tree-sitter-rust.wasm": "node_modules/@repomix/tree-sitter-wasms/out/tree-sitter-rust.wasm",
  "tree-sitter-python.wasm": "node_modules/@repomix/tree-sitter-wasms/out/tree-sitter-python.wasm",
} satisfies Record<(typeof SYMBOLS_SERVER_ASSETS)[number], string>
